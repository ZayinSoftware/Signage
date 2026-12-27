import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { PlaybackEmptyReason } from "../../shared/display-protocol.js";
import { SIGNAGE_NATIVE_PROVIDER_ID, SIGNAGE_NATIVE_RENDERER } from "../../shared/native-images.js";
import {
  advanceCursor,
  nextTimingBoundary,
  remainingMs,
  resumeWindow,
  type TimingCursor,
  type TimingSlot,
  type TimingTimeline,
} from "../../shared/playback-timing.js";
import type { SignageSettings } from "../../shared/settings.js";
import { SIGNAGE_DISPLAY_SELECTION_LIMIT } from "../display/state.js";
import { SignageError } from "../errors.js";
import { SIGNAGE_DEFAULT_AUDIENCE_KEY } from "../providers/contract.js";
import type { ProviderCallOutcome, SignageProviderRegistry } from "../providers/registry.js";
import type { ParsedProviderResolution } from "../providers/validation.js";
import type {
  SelectionChanges,
  SignageStore,
  StoredChannelGroupDetail,
  StoredPlaybackState,
  StoredSelection,
  StoredSelectionVariant,
  StoredSlot,
  StoredTimelineDetail,
  StoredTransport,
} from "../store/types.js";

/**
 * Authoritative playback (ADR 0005).
 *
 * One serialized service owns every channel group's persisted state and timers. Every mutation — a
 * timer firing, an operator command, a provider invalidation — runs serialized against its group,
 * so two commands can never interleave into a state neither asked for.
 *
 * The arithmetic lives in `shared/playback-timing.ts`, compiled into the browser too, so a
 * disconnected display continues with the *same* rules the server reconciles with.
 */

/** What a display and the dashboard are told. Compact by design: large state — timelines, history,
 * renderer payloads — is fetched over authorized HTTP keyed by revision, so a realtime frame stays
 * far inside the platform's ceiling and a client that missed one refetches rather than guesses. */
export interface PlaybackSnapshot {
  readonly groupId: string;
  readonly revision: number;
  readonly serverNowMs: number;
  readonly transport: StoredTransport;
  readonly blackout: boolean;
  readonly activeTimelineId: string | null;
  readonly pendingTimelineId: string | null;
  readonly scheduledTimelineId: string | null;
  readonly scheduledActivationAtMs: number | null;
  readonly currentSelectionId: string | null;
  readonly currentSlotId: string | null;
  readonly startedAtMs: number | null;
  readonly deadlineAtMs: number | null;
  readonly remainingMs: number | null;
  /** The current selection's own revision. A change here means "same slide, new payload", which is
   * what updates a mounted renderer in place rather than restarting its slot. */
  readonly selectionRevision: number | null;
  readonly staticAssetId: string | null;
  readonly emptyBecause: PlaybackEmptyReason | null;
}

/** What one slot came to: something to show, nothing now, or a module that could not say. */
type SlotAnswer =
  | {
      readonly kind: "content";
      readonly resolution: ParsedProviderResolution;
      readonly providerId: string;
      readonly selectionScope: string | null;
    }
  | { readonly kind: "nothing" }
  | { readonly kind: "failed" };

export type PlaybackReason =
  | "activated"
  | "blackout"
  | "invalidated"
  | "next"
  | "paused"
  | "previous"
  | "reload"
  | "resumed"
  | "startup"
  | "static"
  | "timer";

export interface SignagePlaybackServiceOptions {
  readonly store: SignageStore;
  readonly registry: SignageProviderRegistry;
  readonly settings: SignageSettings;
  readonly now?: () => number;
  readonly setTimer?: (handler: () => void, delayMs: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
  readonly onSnapshot?: (snapshot: PlaybackSnapshot, reason: PlaybackReason) => void;
  /** A channel group is gone and has no more snapshots: drop the last one it published. */
  readonly onGroupForgotten?: (groupId: string) => void;
  readonly newId?: () => string;
}

/** How far ahead a timer may be armed. A schedule months away must not become one enormous timer a
 * restart silently loses; the service simply looks again sooner. */
const MAX_TIMER_MS = 60 * 60 * 1000;

/** How soon an active timeline that can show nothing looks again. Content can appear with no instant
 * to wait for and nobody to say so: a picture uploaded, a slide added, a provider that recovered. */
const IDLE_RETRY_MS = 15 * 1000;

export interface SignagePlaybackService {
  /** Creates the one default channel group and its default channel if this installation has none.
   * Exactly one, and no `in-person` or `online` channel: those are an administrator's decision. */
  ensureDefaultGroup(): Promise<StoredChannelGroupDetail>;
  snapshot(groupId: string): Promise<PlaybackSnapshot>;
  reconcile(groupId: string, reason?: PlaybackReason): Promise<PlaybackSnapshot>;
  activate(
    groupId: string,
    timelineId: string,
    when: "now" | "next-boundary" | { readonly at: Date },
  ): Promise<PlaybackSnapshot>;
  pause(groupId: string): Promise<PlaybackSnapshot>;
  resume(groupId: string): Promise<PlaybackSnapshot>;
  next(groupId: string): Promise<PlaybackSnapshot>;
  previous(groupId: string): Promise<PlaybackSnapshot>;
  setBlackout(groupId: string, on: boolean): Promise<PlaybackSnapshot>;
  setStaticHold(groupId: string, assetId: string | null): Promise<PlaybackSnapshot>;
  reload(groupId: string): Promise<PlaybackSnapshot>;
  /** A provider's notification that something it already resolved may have changed, or that it may
   * have something for a group that is waiting for content. */
  invalidate(notice: {
    readonly providerId: string;
    readonly sourceId?: string;
    readonly itemId?: string;
  }): Promise<void>;
  /** Lets go of a channel group that was deleted: its timer, and through `onGroupForgotten` its last
   * snapshot. Called after the deletion commits. */
  forgetGroup(groupId: string): Promise<void>;
  /** Reconciles every group and arms its timer. */
  start(): Promise<void>;
  stop(): void;
}

export function createPlaybackService(
  options: SignagePlaybackServiceOptions,
): SignagePlaybackService {
  const now = options.now ?? (() => Date.now());
  const newId = options.newId ?? randomUUID;
  const setTimer =
    options.setTimer ??
    ((handler: () => void, delayMs: number) => {
      const handle = setTimeout(handler, delayMs);
      handle.unref?.();
      return handle;
    });
  const clearTimer = options.clearTimer ?? ((handle: unknown) => clearTimeout(handle as never));

  /** One promise chain per group. Serialization is the property every guarantee below rests on. */
  const locks = new Map<string, Promise<unknown>>();
  const timers = new Map<string, unknown>();
  /** Why each group whose timeline has nothing to show has nothing. Not stored: the first look after
   * a restart finds it again. */
  const emptyReasons = new Map<string, PlaybackEmptyReason>();
  let running = false;

  function withGroupLock<Result>(groupId: string, run: () => Promise<Result>): Promise<Result> {
    const previous = locks.get(groupId) ?? Promise.resolve();
    const next = previous.then(run, run);
    // The chain must not break on a failure, or one rejected command would deadlock the group.
    const settled = next.then(
      () => undefined,
      () => undefined,
    );
    locks.set(groupId, settled);
    // An idle chain is dropped, so a deleted group, or an id that never named one, leaves nothing.
    void settled.then(() => {
      if (locks.get(groupId) === settled) {
        locks.delete(groupId);
      }
    });
    return next;
  }

  async function requireGroup(groupId: string): Promise<StoredChannelGroupDetail> {
    const detail = await options.store.findChannelGroup(groupId);
    if (!detail) {
      throw new SignageError("SIGNAGE_NOT_FOUND");
    }
    return detail;
  }

  function providerIdFor(slot: StoredSlot, timeline: StoredTimelineDetail): string | undefined {
    if (slot.kind === "pinned-item") {
      return slot.providerId ?? undefined;
    }
    return timeline.sources.find((source) => source.id === slot.sourceId)?.providerId;
  }

  function estimatedDurationFor(slot: StoredSlot, timeline: StoredTimelineDetail): number {
    if (slot.durationOverrideMs !== null) {
      return slot.durationOverrideMs;
    }
    const providerId = providerIdFor(slot, timeline);
    const registered =
      providerId === undefined ? undefined : options.registry.defaultDurationMs(providerId);
    return registered ?? options.settings.nativeImageDurationMs;
  }

  function timingTimelineFor(timeline: StoredTimelineDetail): TimingTimeline {
    const slots: TimingSlot[] = timeline.slots.map((slot) => ({
      eligibleFromMs: slot.eligibleFrom?.getTime() ?? null,
      eligibleUntilMs: slot.eligibleUntil?.getTime() ?? null,
      enabled: slot.enabled,
      estimatedDurationMs: estimatedDurationFor(slot, timeline),
      id: slot.id,
      position: slot.position,
    }));
    return {
      eligibleFromMs: timeline.timeline.eligibleFrom?.getTime() ?? null,
      eligibleUntilMs: timeline.timeline.eligibleUntil?.getTime() ?? null,
      id: timeline.timeline.id,
      slots,
    };
  }

  function variantsOf(
    resolution: ParsedProviderResolution,
    audienceKeys: readonly string[],
  ): StoredSelectionVariant[] {
    const variants: StoredSelectionVariant[] = [];
    const seen = new Set<string>();
    for (const [audienceKey, payload] of resolution.variants) {
      // Only audiences this group actually has, plus the required default. A provider that offered a
      // variant for an audience nobody configured is not an error; it is simply unused.
      if (audienceKey !== SIGNAGE_DEFAULT_AUDIENCE_KEY && !audienceKeys.includes(audienceKey)) {
        continue;
      }
      variants.push({
        audienceKey,
        isDefault: audienceKey === SIGNAGE_DEFAULT_AUDIENCE_KEY,
        payload,
      });
      seen.add(audienceKey);
    }
    if (!seen.has(SIGNAGE_DEFAULT_AUDIENCE_KEY)) {
      // Unreachable: validation already requires the default. Kept because a selection with no
      // default would leave a channel with nothing to render, which is worse than a loud failure.
      throw new SignageError("SIGNAGE_OPERATION_FAILED");
    }
    return variants;
  }

  /** Resolves one slot's content. Anything but content means "skip this slot"; playback's only
   * decision is to move on. Whether it had nothing or could not say matters only when no slot has
   * anything, because that is what the screens then show (ADR 0019). */
  async function resolveSlot(
    group: StoredChannelGroupDetail,
    timeline: StoredTimelineDetail,
    slot: StoredSlot,
    atMs: number,
  ): Promise<SlotAnswer> {
    const providerId = providerIdFor(slot, timeline);
    if (providerId === undefined) {
      return { kind: "failed" };
    }
    const audienceKeys = group.channels.map((channel) => channel.key);
    const request = {
      at: new Date(atMs).toISOString(),
      audienceKeys,
      channelGroupId: group.group.id,
      timelineId: timeline.timeline.id,
      timezone: options.settings.timezone,
    };

    let outcome: ProviderCallOutcome;
    let selectionScope: string | null = null;
    if (slot.kind === "pinned-item") {
      outcome = await options.registry.refresh(providerId, {
        ...request,
        itemId: slot.itemId ?? "",
      });
    } else {
      const source = timeline.sources.find((candidate) => candidate.id === slot.sourceId);
      if (!source) {
        return { kind: "failed" };
      }
      selectionScope = source.selectionScope;
      outcome = await options.registry.resolveNext(providerId, {
        ...request,
        selectionScopeId: source.selectionScope,
        sourceId: source.sourceId,
      });
    }

    if (outcome.kind !== "resolved") {
      return { kind: "failed" };
    }
    if (!outcome.resolution || outcome.resolution.withdrawn) {
      return { kind: "nothing" };
    }
    return { kind: "content", providerId, resolution: outcome.resolution, selectionScope };
  }

  function durationFor(
    slot: StoredSlot,
    resolution: ParsedProviderResolution,
    providerId: string,
  ): number {
    // A slot override wins over everything, then the provider's own answer for this item, then the
    // provider's registered default, then Signage's native-image default.
    return (
      slot.durationOverrideMs ??
      resolution.durationMs ??
      options.registry.defaultDurationMs(providerId) ??
      options.settings.nativeImageDurationMs
    );
  }

  async function recordSelection(input: {
    readonly group: StoredChannelGroupDetail;
    readonly timeline: StoredTimelineDetail;
    readonly slot: StoredSlot;
    readonly providerId: string;
    readonly selectionScope: string | null;
    readonly resolution: ParsedProviderResolution;
    readonly startedAtMs: number;
  }): Promise<StoredSelection> {
    const durationMs = durationFor(input.slot, input.resolution, input.providerId);
    const renderer =
      input.providerId === SIGNAGE_NATIVE_PROVIDER_ID
        ? { contributionId: SIGNAGE_NATIVE_RENDERER, contributionVersion: "1.0.0" }
        : options.registry.rendererFor(input.providerId);
    const id = newId();
    const sequence = await options.store.takeSelectionSequence(input.group.group.id);
    await options.store.insertSelection({
      availableUntil: input.resolution.availableUntil,
      deadlineAt: new Date(input.startedAtMs + durationMs),
      durationMs,
      groupId: input.group.group.id,
      id,
      itemId: input.resolution.itemId,
      itemLabel: input.resolution.label,
      itemRevision: input.resolution.itemRevision,
      pictures: input.resolution.pictures,
      presentation: input.resolution.presentation ?? null,
      providerId: input.providerId,
      rendererContributionId: renderer?.contributionId ?? null,
      rendererContributionVersion: renderer?.contributionVersion ?? null,
      selectionScope: input.selectionScope,
      sequence,
      slotId: input.slot.id,
      stale: false,
      startedAt: new Date(input.startedAtMs),
      timelineId: input.timeline.timeline.id,
      variants: variantsOf(
        input.resolution,
        input.group.channels.map((channel) => channel.key),
      ),
      withdrawn: false,
    });
    await options.store.pruneSelections(
      input.group.group.id,
      options.settings.playbackHistoryLimit,
    );
    const stored = await options.store.findSelection(id);
    if (!stored) {
      throw new SignageError("SIGNAGE_OPERATION_FAILED");
    }
    return stored;
  }

  function transportOf(state: {
    readonly paused: boolean;
    readonly staticAssetId: string | null;
    readonly currentSelectionId: string | null;
  }): StoredTransport {
    if (state.staticAssetId !== null) {
      return "static";
    }
    if (state.paused) {
      return "paused";
    }
    return state.currentSelectionId === null ? "idle" : "playing";
  }

  function emptyReasonFor(state: StoredPlaybackState): PlaybackEmptyReason | null {
    if (state.currentSelectionId !== null) {
      return null;
    }
    return state.activeTimelineId === null
      ? "nothing-now"
      : (emptyReasons.get(state.groupId) ?? null);
  }

  async function buildSnapshot(groupId: string, atMs: number): Promise<PlaybackSnapshot> {
    const detail = await requireGroup(groupId);
    const state = detail.playback;
    const selection =
      state.currentSelectionId === null
        ? undefined
        : await options.store.findSelection(state.currentSelectionId);
    const cursor = {
      deadlineAtMs: state.slotDeadlineAt?.getTime() ?? null,
      slotId: state.currentSlotId,
      startedAtMs: state.slotStartedAt?.getTime() ?? null,
    };
    return {
      activeTimelineId: state.activeTimelineId,
      blackout: state.blackout,
      currentSelectionId: state.currentSelectionId,
      currentSlotId: state.currentSlotId,
      deadlineAtMs: cursor.deadlineAtMs,
      emptyBecause: emptyReasonFor(state),
      groupId,
      pendingTimelineId: state.pendingTimelineId,
      remainingMs:
        state.paused || state.staticAssetId !== null
          ? state.pausedRemainingMs
          : remainingMs(cursor, atMs),
      revision: state.revision,
      scheduledActivationAtMs: state.scheduledActivationAt?.getTime() ?? null,
      scheduledTimelineId: state.scheduledTimelineId,
      selectionRevision: selection?.revision ?? null,
      serverNowMs: atMs,
      startedAtMs: cursor.startedAtMs,
      staticAssetId: state.staticAssetId,
      transport: transportOf(state),
    };
  }

  function armTimer(groupId: string, boundaryMs: number | null, atMs: number): void {
    const existing = timers.get(groupId);
    if (existing !== undefined) {
      clearTimer(existing);
      timers.delete(groupId);
    }
    if (!running || boundaryMs === null) {
      return;
    }
    const delay = Math.min(MAX_TIMER_MS, Math.max(0, boundaryMs - atMs));
    timers.set(
      groupId,
      setTimer(() => {
        timers.delete(groupId);
        void reconcile(groupId, "timer").catch((error: unknown) => {
          if (error instanceof SignageError && error.code === "SIGNAGE_NOT_FOUND") {
            // The group itself is gone. Looking again would fail the same way every second, forever.
            forget(groupId);
            return;
          }
          // A failed reconciliation must not stop the clock. The next command or the next arm
          // recovers, and nothing about the failure reaches a screen.
          armTimer(groupId, atMs + 1000, atMs);
        });
      }, delay),
    );
  }

  function forget(groupId: string): void {
    armTimer(groupId, null, now());
    emptyReasons.delete(groupId);
    try {
      options.onGroupForgotten?.(groupId);
    } catch {
      // Observability must never change committed playback state.
    }
  }

  function publish(snapshot: PlaybackSnapshot, reason: PlaybackReason): void {
    try {
      options.onSnapshot?.(snapshot, reason);
    } catch {
      // Observability must never change committed playback state.
    }
  }

  /**
   * Walks one group's clock forward to `atMs`.
   *
   * The order is deliberate: a due scheduled activation first (it is the operator's intention for
   * this instant), then held states, then the pending activation at a boundary, then the ordinary
   * advance. Doing the advance first would spend one slide of the old timeline after the moment the
   * new one was supposed to start.
   */
  async function reconcileLocked(
    groupId: string,
    atMs: number,
    reason: PlaybackReason,
  ): Promise<PlaybackSnapshot> {
    let detail = await requireGroup(groupId);
    let state = detail.playback;
    const startedAtRevision = state.revision;

    // A scheduled activation is applied at its own instant, not at the moment the timer happened to
    // fire, so a late callback does not shift the service.
    if (state.scheduledTimelineId !== null && state.scheduledActivationAt !== null) {
      const dueAtMs = state.scheduledActivationAt.getTime();
      if (dueAtMs <= atMs) {
        await options.store.updatePlayback(groupId, {
          activeTimelineId: state.scheduledTimelineId,
          currentSelectionId: null,
          currentSlotId: null,
          pendingRequestedAt: null,
          pendingTimelineId: null,
          scheduledActivationAt: null,
          scheduledTimelineId: null,
          slotDeadlineAt: null,
          slotStartedAt: null,
        });
        detail = await requireGroup(groupId);
        state = detail.playback;
      }
    }

    if (state.activeTimelineId === null) {
      const snapshot = await buildSnapshot(groupId, atMs);
      armTimer(groupId, state.scheduledActivationAt?.getTime() ?? null, atMs);
      publish(snapshot, reason);
      return snapshot;
    }

    // Paused and static hold both freeze the cursor. The hidden timeline does not advance, and the
    // remainder is preserved exactly so resuming continues the same slide.
    if (state.paused || state.staticAssetId !== null) {
      const snapshot = await buildSnapshot(groupId, atMs);
      armTimer(groupId, state.scheduledActivationAt?.getTime() ?? null, atMs);
      publish(snapshot, reason);
      return snapshot;
    }

    let timeline = await options.store.findTimeline(state.activeTimelineId);
    if (!timeline) {
      // The active timeline was deleted out from under playback. Nothing can be shown, and inventing
      // content would be worse than saying so.
      await options.store.updatePlayback(groupId, {
        activeTimelineId: null,
        currentSelectionId: null,
        currentSlotId: null,
        slotDeadlineAt: null,
        slotStartedAt: null,
      });
      const snapshot = await buildSnapshot(groupId, atMs);
      publish(snapshot, reason);
      return snapshot;
    }

    let cursor = {
      deadlineAtMs: state.slotDeadlineAt?.getTime() ?? null,
      slotId: state.currentSlotId,
      startedAtMs: state.slotStartedAt?.getTime() ?? null,
    };

    // A queued activation takes effect at the first boundary, which is the whole point of asking for
    // one: an operator who wanted it now would have said now.
    if (state.pendingTimelineId !== null) {
      const boundaryMs = cursor.deadlineAtMs;
      if (boundaryMs === null || boundaryMs <= atMs) {
        const pending = await options.store.findTimeline(state.pendingTimelineId);
        await options.store.updatePlayback(groupId, {
          activeTimelineId: state.pendingTimelineId,
          currentSelectionId: null,
          currentSlotId: null,
          pendingRequestedAt: null,
          pendingTimelineId: null,
          slotDeadlineAt: null,
          slotStartedAt: null,
        });
        detail = await requireGroup(groupId);
        state = detail.playback;
        if (!pending) {
          const snapshot = await buildSnapshot(groupId, atMs);
          publish(snapshot, reason);
          return snapshot;
        }
        timeline = pending;
        cursor = {
          deadlineAtMs: null,
          slotId: null,
          startedAtMs: boundaryMs === null ? atMs : boundaryMs,
        };
      }
    }

    const timing = timingTimelineFor(timeline);

    /** A slot was skipped because its module could not answer, not because it had nothing. */
    let failed = false;

    /** Nothing can be shown now, so this looks again soon as well as at the next window. A look that
     * finds the group idle as it was writes nothing and tells nobody (ADR 0005). */
    const goIdle = async (from: TimingCursor): Promise<PlaybackSnapshot> => {
      const emptyBecause = failed ? "content-failed" : "nothing-now";
      // Known before the revision moves: a screen that asks at the new revision asks only once.
      const reasonChanged = emptyReasons.get(groupId) !== emptyBecause;
      emptyReasons.set(groupId, emptyBecause);
      if (
        state.currentSelectionId !== null ||
        state.currentSlotId !== null ||
        state.slotDeadlineAt !== null ||
        state.slotStartedAt !== null
      ) {
        await options.store.updatePlayback(groupId, {
          currentSelectionId: null,
          currentSlotId: null,
          slotDeadlineAt: null,
          slotStartedAt: null,
        });
      } else if (reasonChanged) {
        // Still nothing to show, but for another reason, and screens show that differently.
        await options.store.updatePlayback(groupId, {});
      }
      const snapshot = await buildSnapshot(groupId, atMs);
      const boundaryMs = nextTimingBoundary(timing, from, atMs) ?? Number.POSITIVE_INFINITY;
      armTimer(groupId, Math.min(boundaryMs, atMs + IDLE_RETRY_MS), atMs);
      const nobodyAsked = reason === "timer" || reason === "invalidated";
      if (!nobodyAsked || snapshot.revision !== startedAtRevision) {
        publish(snapshot, reason);
      }
      return snapshot;
    };

    // Bounded: every slot may legitimately have nothing available, and one pass proves it.
    const attempts = Math.max(1, timeline.slots.length);
    for (let attempt = 0; attempt <= attempts; attempt += 1) {
      const advance = advanceCursor(timing, cursor, atMs);

      if (advance.kind === "hold") {
        const snapshot = await buildSnapshot(groupId, atMs);
        armTimer(groupId, nextTimingBoundary(timing, cursor, atMs), atMs);
        publish(snapshot, reason);
        return snapshot;
      }

      if (advance.kind === "empty") {
        return goIdle(cursor);
      }

      const slot = timeline.slots.find((candidate) => candidate.id === advance.slotId);
      if (!slot) {
        break;
      }
      const resolved = await resolveSlot(detail, timeline, slot, advance.startedAtMs);
      if (resolved.kind !== "content") {
        // Nothing available for this slot right now. Skip it **immediately** — no error, no gap, no
        // slate — by continuing from exactly where it would have started.
        failed ||= resolved.kind === "failed";
        cursor = {
          deadlineAtMs: advance.startedAtMs,
          slotId: slot.id,
          startedAtMs: advance.startedAtMs,
        };
        continue;
      }

      const selection = await recordSelection({
        group: detail,
        providerId: resolved.providerId,
        resolution: resolved.resolution,
        selectionScope: resolved.selectionScope,
        slot,
        startedAtMs: advance.startedAtMs,
        timeline,
      });
      await options.store.updatePlayback(groupId, {
        currentSelectionId: selection.id,
        currentSlotId: slot.id,
        pausedRemainingMs: null,
        slotDeadlineAt: selection.deadlineAt,
        slotStartedAt: selection.startedAt,
      });
      emptyReasons.delete(groupId);
      const snapshot = await buildSnapshot(groupId, atMs);
      armTimer(
        groupId,
        nextTimingBoundary(
          timing,
          {
            deadlineAtMs: selection.deadlineAt?.getTime() ?? null,
            slotId: slot.id,
            startedAtMs: selection.startedAt?.getTime() ?? null,
          },
          atMs,
        ),
        atMs,
      );
      publish(snapshot, reason);
      return snapshot;
    }

    // Every eligible slot had nothing available. The screens go black, or show the slate if a module
    // could not answer; nothing is invented.
    return goIdle(cursor);
  }

  function reconcile(groupId: string, reason: PlaybackReason = "timer"): Promise<PlaybackSnapshot> {
    return withGroupLock(groupId, () => reconcileLocked(groupId, now(), reason));
  }

  /** A timeline is active and running, and there was nothing to show: the screens are waiting. */
  function isWaitingForContent(state: StoredPlaybackState): boolean {
    return (
      state.activeTimelineId !== null &&
      state.currentSelectionId === null &&
      !state.paused &&
      state.staticAssetId === null
    );
  }

  /** What was asked to get this answer. Two slots, or two rounds of one, can ask the same. */
  function questionOf(selection: StoredSelection): string {
    const { itemId, providerId, selectionScope, timelineId } = selection;
    return JSON.stringify([providerId, itemId, timelineId, selectionScope]);
  }

  function itemOf(selection: StoredSelection): string {
    return JSON.stringify([selection.providerId, selection.itemId]);
  }

  /**
   * Of these answers, newest first, the ones that something may still be taken from: what is current,
   * and for each slot the newest answer to each question. A display with no network plays on from them
   * (`src/browser/offline.ts`), and `previous` takes the latest word on an item from them. So a change
   * to one of these matters even while another slide is up, and one to an older answer does not.
   */
  function latestAnswers(
    detail: StoredChannelGroupDetail,
    history: readonly StoredSelection[],
  ): StoredSelection[] {
    const seen = new Set<string>();
    return history.filter((selection) => {
      const answer = JSON.stringify([selection.slotId, questionOf(selection)]);
      const newest = !seen.has(answer);
      seen.add(answer);
      return newest || selection.id === detail.playback.currentSelectionId;
    });
  }

  function historyOf(groupId: string): Promise<readonly StoredSelection[]> {
    return options.store.listSelections(groupId, options.settings.playbackHistoryLimit);
  }

  /**
   * Asks again about these and stores what is different, **without touching any deadline**. This is
   * what turns a cancelled event into an updated React slide rather than a restarted slot, and what
   * keeps a slide that was taken down from coming back on a screen that loses its network.
   *
   * Every answer in the history that counts gets the new word, and not only these: the others are
   * what screens hold and what `previous` goes by. Nothing available now is said of the one question.
   * Taken down is said of the item, so it holds wherever that item was shown.
   *
   * Each question is asked once, and all of them together, so a slow provider costs the group one
   * provider deadline and not one for each item.
   */
  async function refreshAnswers(
    detail: StoredChannelGroupDetail,
    history: readonly StoredSelection[],
    about: readonly StoredSelection[],
    atMs: number,
  ): Promise<{ readonly changed: boolean }> {
    const asked = new Map<string, Promise<ProviderCallOutcome>>();
    for (const selection of about) {
      const { itemId, providerId, selectionScope, timelineId } = selection;
      const question = questionOf(selection);
      if (timelineId === null || asked.has(question)) {
        continue;
      }
      asked.set(
        question,
        options.registry.refresh(providerId, {
          at: new Date(atMs).toISOString(),
          audienceKeys: detail.channels.map((channel) => channel.key),
          channelGroupId: detail.group.id,
          itemId,
          timelineId,
          timezone: options.settings.timezone,
          ...(selectionScope === null ? {} : { selectionScopeId: selectionScope }),
        }),
      );
    }
    const answered = new Map<string, ProviderCallOutcome>();
    const takenDown = new Map<string, ProviderCallOutcome>();
    for (const selection of about) {
      const question = questionOf(selection);
      const outcome = await asked.get(question);
      if (outcome) {
        answered.set(question, outcome);
        if (outcome.kind === "resolved" && outcome.resolution?.withdrawn) {
          takenDown.set(itemOf(selection), outcome);
        }
      }
    }

    const changed: string[] = [];
    for (const selection of latestAnswers(detail, history)) {
      const outcome = takenDown.get(itemOf(selection)) ?? answered.get(questionOf(selection));
      const isCurrent = selection.id === detail.playback.currentSelectionId;
      const changes = outcome && changesFrom(selection, outcome, isCurrent, detail, atMs);
      if (changes) {
        await options.store.updateSelection(selection.id, { ...changes, bumpRevision: true });
        changed.push(selection.id);
      }
    }
    if (changed.some((id) => id !== detail.playback.currentSelectionId)) {
      // A screen fetches again when the group's revision moves or its current selection's does, and
      // this was neither.
      await options.store.updatePlayback(detail.group.id, {});
    }
    return { changed: changed.length > 0 };
  }

  /**
   * The first of these that may still go on a wall, as it is now. What was taken down or has ended
   * since is passed over: nobody goes back for that.
   *
   * What counts is the latest word on its item, which is with the newest time it was up and not with
   * this one. It is asked for again first, and a provider that can't answer leaves it standing.
   */
  async function firstStillShown(
    detail: StoredChannelGroupDetail,
    history: readonly StoredSelection[],
    candidates: readonly StoredSelection[],
    atMs: number,
  ): Promise<StoredSelection | undefined> {
    const gone = new Set<string>();
    let known = history;
    for (const candidate of candidates) {
      const question = questionOf(candidate);
      if (gone.has(question)) {
        continue;
      }
      if ((await refreshAnswers(detail, known, [candidate], atMs)).changed) {
        known = await historyOf(detail.group.id);
      }
      const latest = known.find((selection) => questionOf(selection) === question) ?? candidate;
      if (mayBeShown(latest, atMs)) {
        const stored = known.find((selection) => selection.id === candidate.id) ?? candidate;
        const answer = answerOf(latest);
        if (!isDeepStrictEqual(answer, answerOf(stored))) {
          await options.store.updateSelection(stored.id, { ...answer, bumpRevision: true });
        }
        return stored;
      }
      gone.add(question);
    }
    return undefined;
  }

  /** Nobody took it down, and its last day has not come. */
  function mayBeShown(selection: StoredSelection, atMs: number): boolean {
    const { availableUntil, withdrawn } = selection;
    return !withdrawn && (availableUntil === null || availableUntil.getTime() > atMs);
  }

  /**
   * The slot of a slide that was paused or lay under a held image goes on with what was left of it.
   * One that was taken down or has ended meanwhile has nothing left, so what follows it comes next
   * instead of the slide coming back.
   */
  async function unfrozen(playback: StoredPlaybackState, atMs: number) {
    const selection =
      playback.currentSelectionId === null
        ? undefined
        : await options.store.findSelection(playback.currentSelectionId);
    if (!selection) {
      return { pausedRemainingMs: null, slotDeadlineAt: null, slotStartedAt: null };
    }
    const { durationMs } = selection;
    const remainder = mayBeShown(selection, atMs) ? (playback.pausedRemainingMs ?? durationMs) : 0;
    const window = resumeWindow(atMs, remainder, durationMs);
    return {
      pausedRemainingMs: null,
      slotDeadlineAt: new Date(window.deadlineAtMs),
      slotStartedAt: new Date(window.startedAtMs),
    };
  }

  /** What a provider said about an item, apart from when and where it was shown. */
  function answerOf(selection: StoredSelection): SelectionChanges {
    const { availableUntil, itemLabel, itemRevision, pictures, presentation, stale } = selection;
    const { variants, withdrawn } = selection;
    return {
      availableUntil,
      itemLabel,
      itemRevision,
      pictures,
      presentation,
      stale,
      variants,
      withdrawn,
    };
  }

  /** What a provider's new answer changes about one it gave before, or `undefined` for nothing: no
   * revision moves, so no client is woken by nothing. */
  function changesFrom(
    selection: StoredSelection,
    outcome: ProviderCallOutcome,
    isCurrent: boolean,
    detail: StoredChannelGroupDetail,
    atMs: number,
  ): SelectionChanges | undefined {
    if (outcome.kind !== "resolved") {
      // A temporary failure keeps the last known good item and marks the one on screen stale. It
      // never resets the slot, and it never erases what was already persisted.
      return isCurrent && !selection.stale ? { stale: true } : undefined;
    }
    const { resolution } = outcome;
    if (resolution === null) {
      // Not available now. The current frame stays, and the slot ends on its own deadline. After
      // that a screen on its own skips the item, as this server would.
      const ended = selection.availableUntil !== null && selection.availableUntil.getTime() <= atMs;
      return ended ? undefined : { availableUntil: new Date(atMs) };
    }
    if (resolution.withdrawn) {
      // Explicitly gone. Marked, and removed at the next reconciliation boundary rather than
      // mid-slide.
      return selection.withdrawn ? undefined : { withdrawn: true };
    }
    if (
      resolution.itemRevision === selection.itemRevision &&
      !selection.stale &&
      !selection.withdrawn &&
      resolution.availableUntil?.getTime() === selection.availableUntil?.getTime() &&
      resolution.itemId === selection.itemId
    ) {
      return undefined;
    }
    return {
      availableUntil: resolution.availableUntil,
      itemLabel: resolution.label,
      itemRevision: resolution.itemRevision,
      pictures: resolution.pictures,
      presentation: resolution.presentation ?? null,
      stale: false,
      variants: variantsOf(
        resolution,
        detail.channels.map((channel) => channel.key),
      ),
      withdrawn: false,
    };
  }

  const service: SignagePlaybackService = {
    async activate(
      groupId: string,
      timelineId: string,
      when: "now" | "next-boundary" | { readonly at: Date },
    ): Promise<PlaybackSnapshot> {
      return withGroupLock(groupId, async () => {
        const atMs = now();
        const detail = await requireGroup(groupId);
        const timeline = await options.store.findTimeline(timelineId);
        if (!timeline) {
          throw new SignageError("SIGNAGE_NOT_FOUND");
        }

        if (typeof when === "object") {
          if (when.at.getTime() <= atMs) {
            throw new SignageError("SIGNAGE_INVALID_REQUEST", { field: "at" });
          }
          await options.store.updatePlayback(groupId, {
            scheduledActivationAt: when.at,
            scheduledTimelineId: timelineId,
          });
          return reconcileLocked(groupId, atMs, "activated");
        }

        if (when === "next-boundary" && detail.playback.activeTimelineId !== null) {
          if (detail.playback.activeTimelineId === timelineId) {
            // Already what is running. An exact no-op writes nothing.
            return buildSnapshot(groupId, atMs);
          }
          await options.store.updatePlayback(groupId, {
            pendingRequestedAt: new Date(atMs),
            pendingTimelineId: timelineId,
          });
          return reconcileLocked(groupId, atMs, "activated");
        }

        await options.store.updatePlayback(groupId, {
          activeTimelineId: timelineId,
          currentSelectionId: null,
          currentSlotId: null,
          pausedRemainingMs: null,
          pendingRequestedAt: null,
          pendingTimelineId: null,
          slotDeadlineAt: null,
          slotStartedAt: null,
        });
        return reconcileLocked(groupId, atMs, "activated");
      });
    },

    async ensureDefaultGroup(): Promise<StoredChannelGroupDetail> {
      const existing = await options.store.listChannelGroups();
      const first = existing[0];
      if (first) {
        return first;
      }
      const groupId = newId();
      await options.store.createChannelGroup({
        channelId: newId(),
        channelName: "Default",
        groupId,
        name: "Main",
      });
      return requireGroup(groupId);
    },

    async forgetGroup(groupId: string): Promise<void> {
      // In the group's own turn: work that was already queued may still arm a timer or publish, and
      // everything queued after this finds no group.
      await withGroupLock(groupId, async () => forget(groupId));
    },

    async invalidate(notice): Promise<void> {
      const groups = await options.store.listChannelGroups();
      const failures: unknown[] = [];

      const tell = (groupId: string) =>
        withGroupLock(groupId, async () => {
          const atMs = now();
          const detail = await requireGroup(groupId);
          // A notice that names an item is about that item, however long ago it was up. One that
          // names none is about what comes next as much as what was given already, so everything a
          // screen holds is asked about rather than assumed unaffected.
          const { currentSelectionId } = detail.playback;
          const history = await historyOf(groupId);
          const about = history.filter(
            (selection, index) =>
              selection.providerId === notice.providerId &&
              (notice.itemId === undefined
                ? index < SIGNAGE_DISPLAY_SELECTION_LIMIT || selection.id === currentSelectionId
                : selection.itemId === notice.itemId),
          );
          const result = await refreshAnswers(detail, history, about, atMs);
          if (result.changed) {
            publish(await buildSnapshot(groupId, atMs), "invalidated");
          }

          const { activeTimelineId } = detail.playback;
          if (activeTimelineId === null || !isWaitingForContent(detail.playback)) {
            return;
          }
          // Nothing is showing. If this provider is part of what should be, it may have it now.
          const timeline = await options.store.findTimeline(activeTimelineId);
          if (timeline?.slots.some((slot) => providerIdFor(slot, timeline) === notice.providerId)) {
            await reconcileLocked(groupId, atMs, "invalidated");
          }
        });

      for (const { group } of groups) {
        try {
          await tell(group.id);
        } catch (error) {
          // One group's trouble never keeps the others from hearing. A group can be deleted at any
          // point in its turn, and one that is gone has nothing to hear; anything else is reported.
          const gone = await options.store.findChannelGroup(group.id).then(
            (detail) => detail === undefined,
            () => false,
          );
          if (!gone) {
            failures.push(error);
          }
        }
      }
      if (failures.length > 0) {
        throw failures[0];
      }
    },

    async next(groupId: string): Promise<PlaybackSnapshot> {
      return withGroupLock(groupId, async () => {
        const atMs = now();
        const detail = await requireGroup(groupId);
        // Ending the current slot *now* is what "next" means; reconciliation then does the ordinary
        // work of choosing what follows, so skipping, wraparound, and eligibility all still apply.
        await options.store.updatePlayback(groupId, {
          pausedRemainingMs: null,
          slotDeadlineAt: new Date(atMs),
          slotStartedAt: detail.playback.slotStartedAt ?? new Date(atMs),
        });
        return reconcileLocked(groupId, atMs, "next");
      });
    },

    async pause(groupId: string): Promise<PlaybackSnapshot> {
      return withGroupLock(groupId, async () => {
        const atMs = now();
        const detail = await requireGroup(groupId);
        if (detail.playback.paused) {
          return buildSnapshot(groupId, atMs);
        }
        const remaining = remainingMs(
          {
            deadlineAtMs: detail.playback.slotDeadlineAt?.getTime() ?? null,
            slotId: detail.playback.currentSlotId,
            startedAtMs: detail.playback.slotStartedAt?.getTime() ?? null,
          },
          atMs,
        );
        // The remainder is preserved and the window cleared, so nothing about the frozen slide can
        // be mistaken for a running one.
        await options.store.updatePlayback(groupId, {
          paused: true,
          pausedRemainingMs: remaining,
          slotDeadlineAt: null,
          slotStartedAt: null,
        });
        const snapshot = await buildSnapshot(groupId, atMs);
        armTimer(groupId, null, atMs);
        publish(snapshot, "paused");
        return snapshot;
      });
    },

    async previous(groupId: string): Promise<PlaybackSnapshot> {
      return withGroupLock(groupId, async () => {
        const atMs = now();
        const detail = await requireGroup(groupId);
        const history = await historyOf(groupId);
        const currentIndex = history.findIndex(
          (selection) => selection.id === detail.playback.currentSelectionId,
        );
        // `previous` walks **actual resolved playback**, not the slot order: what was on screen
        // before is what an operator means, including a slot that was skipped for being empty.
        const earlier = history.slice(currentIndex + 1);
        const target = await firstStillShown(detail, history, earlier, atMs);
        if (!target) {
          const snapshot = await buildSnapshot(groupId, atMs);
          if (
            snapshot.revision !== detail.playback.revision ||
            snapshot.selectionRevision !== (history[currentIndex]?.revision ?? null)
          ) {
            publish(snapshot, "previous");
          }
          return snapshot;
        }
        // The same occurrence is re-anchored rather than duplicated, so pressing previous twice
        // continues backwards instead of oscillating.
        await options.store.updateSelection(target.id, {
          deadlineAt: new Date(atMs + target.durationMs),
          startedAt: new Date(atMs),
        });
        await options.store.updatePlayback(groupId, {
          currentSelectionId: target.id,
          currentSlotId: target.slotId,
          pausedRemainingMs: null,
          slotDeadlineAt: new Date(atMs + target.durationMs),
          slotStartedAt: new Date(atMs),
        });
        emptyReasons.delete(groupId);
        const snapshot = await buildSnapshot(groupId, atMs);
        armTimer(groupId, atMs + target.durationMs, atMs);
        publish(snapshot, "previous");
        return snapshot;
      });
    },

    async reconcile(groupId: string, reason: PlaybackReason = "timer"): Promise<PlaybackSnapshot> {
      return reconcile(groupId, reason);
    },

    async reload(groupId: string): Promise<PlaybackSnapshot> {
      return withGroupLock(groupId, async () => {
        const atMs = now();
        const detail = await requireGroup(groupId);
        if (isWaitingForContent(detail.playback)) {
          // There is no frame to protect: look for one.
          return reconcileLocked(groupId, atMs, "reload");
        }
        // The current frame and its deadline are deliberately untouched: reload refreshes what is
        // showing and what comes next, and an operator pressing it must not see the wall blink.
        const history = await historyOf(groupId);
        const current = history.find(
          (selection) => selection.id === detail.playback.currentSelectionId,
        );
        if (current) {
          await refreshAnswers(detail, history, [current], atMs);
        }
        const snapshot = await buildSnapshot(groupId, atMs);
        publish(snapshot, "reload");
        return snapshot;
      });
    },

    async resume(groupId: string): Promise<PlaybackSnapshot> {
      return withGroupLock(groupId, async () => {
        const atMs = now();
        const detail = await requireGroup(groupId);
        if (!detail.playback.paused && detail.playback.staticAssetId === null) {
          return buildSnapshot(groupId, atMs);
        }
        await options.store.updatePlayback(groupId, {
          ...(await unfrozen(detail.playback, atMs)),
          paused: false,
          staticAssetId: null,
        });
        return reconcileLocked(groupId, atMs, "resumed");
      });
    },

    async setBlackout(groupId: string, on: boolean): Promise<PlaybackSnapshot> {
      return withGroupLock(groupId, async () => {
        const atMs = now();
        const detail = await requireGroup(groupId);
        if (detail.playback.blackout === on) {
          return buildSnapshot(groupId, atMs);
        }
        // Blackout covers the output and changes nothing else: the hidden timeline keeps its
        // deadlines, keeps advancing, and keeps resolving, so clearing it lands where it would have.
        await options.store.updatePlayback(groupId, { blackout: on });
        const snapshot = await buildSnapshot(groupId, atMs);
        publish(snapshot, "blackout");
        return snapshot;
      });
    },

    async setStaticHold(groupId: string, assetId: string | null): Promise<PlaybackSnapshot> {
      return withGroupLock(groupId, async () => {
        const atMs = now();
        const detail = await requireGroup(groupId);
        if (assetId === null) {
          if (detail.playback.staticAssetId === null) {
            return buildSnapshot(groupId, atMs);
          }
          await options.store.updatePlayback(groupId, {
            ...(await unfrozen(detail.playback, atMs)),
            staticAssetId: null,
          });
          return reconcileLocked(groupId, atMs, "static");
        }

        const image = await options.store.findImage(assetId);
        if (image?.status !== "ready") {
          throw new SignageError("SIGNAGE_NOT_FOUND");
        }
        if (image.expiresAt !== null && image.expiresAt.getTime() <= atMs) {
          throw new SignageError("SIGNAGE_CONFLICT", { reason: "expired" });
        }
        // The normal cursor and its remainder are preserved underneath, which is exactly what makes
        // clearing a hold continue the same slide rather than restart the loop.
        const remaining = remainingMs(
          {
            deadlineAtMs: detail.playback.slotDeadlineAt?.getTime() ?? null,
            slotId: detail.playback.currentSlotId,
            startedAtMs: detail.playback.slotStartedAt?.getTime() ?? null,
          },
          atMs,
        );
        await options.store.updatePlayback(groupId, {
          pausedRemainingMs: detail.playback.pausedRemainingMs ?? remaining,
          slotDeadlineAt: null,
          slotStartedAt: null,
          staticAssetId: assetId,
        });
        const snapshot = await buildSnapshot(groupId, atMs);
        armTimer(groupId, null, atMs);
        publish(snapshot, "static");
        return snapshot;
      });
    },

    async snapshot(groupId: string): Promise<PlaybackSnapshot> {
      return buildSnapshot(groupId, now());
    },

    async start(): Promise<void> {
      running = true;
      const groups = await options.store.listChannelGroups();
      for (const group of groups) {
        await reconcile(group.group.id, "startup");
      }
    },

    stop(): void {
      running = false;
      for (const handle of timers.values()) {
        clearTimer(handle);
      }
      timers.clear();
    },
  };

  return service;
}
