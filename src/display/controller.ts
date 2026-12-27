import type { ModuleUiHostContext } from "@ekklesia/module-ui-sdk";
import { displayRetryDelayMs } from "../browser/backoff.js";
import {
  isOver,
  type OfflineSnapshot,
  resolveOffline,
  serverNowFrom,
  snapshotFrom,
  withLatestAnswers,
} from "../browser/offline.js";
import { createSceneStage, type SceneStage } from "../browser/scene.js";
import {
  nativeSceneRequestFor,
  type ScenePictures,
  type SceneSelection,
  sceneRequestFor,
} from "../browser/scene-request.js";
import {
  createBrowserMediaCache,
  createBrowserStore,
  type SignageLocalStore,
  type SignageMediaCache,
  signageMediaKey,
} from "../browser/storage.js";
import {
  assignedChannelOf,
  type DisplayChannelState,
  type DisplayHeartbeat,
  type DisplayRealtimeGroup,
  parseViewerSessionResponse,
  type ViewerSessionResponse,
} from "../shared/display-protocol.js";

/**
 * The display: what it fetches, what it shows, and what it reports.
 *
 * The order of operations is the product. Server state arrives, the scene is prepared in the hidden
 * layer and *awaited*, and only then does the incoming layer fade in over an outgoing layer that was
 * never touched. When content cannot be prepared, the last good frame stays exactly where it is and
 * the failure becomes a bounded, sanitized code in the next heartbeat — never anything on screen.
 *
 * Everything the platform provides arrives through the host context: the API client, realtime, and
 * the renderers other modules contributed. Nothing here builds a URL, opens a socket, or reaches for
 * a credential.
 */

const VIEWER_KEY_STORAGE = "viewer-key";
const SNAPSHOT_STORAGE = "last-known-good";
/** A safety-net refetch. Realtime drives every transition, but a display that missed one message
 * must not sit on a stale frame until the next; and a delivery URL has a finite life. */
const REFRESH_INTERVAL_MS = 4 * 60 * 1000;
/** The longest wait before looking again. A browser fires a timer of more than about 24 days at once. */
const MAX_TIMER_MS = 24 * 60 * 60 * 1000;

/** The channel state a display renders, exactly as the server sends it (`src/shared`). */
export type DisplayChannelStateView = DisplayChannelState;

/** The display's registration, exactly as the server answers it (`src/shared`). */
export type DisplaySessionView = ViewerSessionResponse;

/** The longest a slide waits for pictures this display does not have yet. It is rarely needed: the
 * pictures of the slides that come next are fetched ahead. */
const PICTURE_WAIT_MS = 3000;

type ScenePicture = NonNullable<SceneSelection["pictures"]>[number];

/** Where one of another module's pictures is stored. Named by the picture and not by the item, so two
 * items showing one picture share one copy. */
function pictureCacheKey(providerId: string, picture: ScenePicture): string {
  return signageMediaKey({
    itemId: picture.key,
    itemRevision: picture.revision,
    providerId,
    rendition: "picture",
  });
}

function nativeCacheKey(selection: SceneSelection): string {
  return signageMediaKey({
    itemId: selection.itemId,
    itemRevision: selection.itemRevision,
    providerId: selection.providerId,
    rendition: "display",
  });
}

/** Everything a selection is drawn from that this display keeps its own copy of. */
function mediaKeysOf(selection: SceneSelection): readonly string[] {
  return selection.renderer.kind === "native-image"
    ? [nativeCacheKey(selection)]
    : (selection.pictures ?? []).map((picture) => pictureCacheKey(selection.providerId, picture));
}

/** What an operator can see about this screen, and what a test asserts on. Sanitized by
 * construction: identity, counts, and a code. */
export interface DisplayDiagnostics {
  readonly viewerId: string | undefined;
  readonly channelId: string | undefined;
  readonly renderedKey: string | undefined;
  readonly renderedSelectionId: string | undefined;
  readonly slate: boolean;
  readonly blackout: boolean;
  readonly online: boolean;
  /** Whether this display is currently continuing from its own persisted state rather than from the
   * server. Reported so an operator can see it; never sent back as authority. */
  readonly offline: boolean;
  readonly offlineReady: boolean;
  readonly cachedAssetCount: number;
  readonly unusableSelectionIds: readonly string[];
  readonly lastError: { readonly code: string; readonly detail: string | null } | undefined;
}

export interface DisplayControllerOptions {
  readonly context: ModuleUiHostContext;
  readonly root: Element;
  readonly now?: () => number;
  readonly setTimer?: (handler: () => void, delayMs: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
  readonly store?: SignageLocalStore;
  readonly media?: SignageMediaCache;
  readonly decodeImage?: (image: HTMLImageElement) => Promise<void>;
  readonly newViewerKey?: () => string;
  readonly onDiagnostics?: (diagnostics: DisplayDiagnostics) => void;
  /** Suppresses viewer registration and heartbeats. The management preview uses this: it renders
   * exactly what a wall renders, and must not appear in the display roster while doing so. */
  readonly telemetry?: boolean;
}

export interface DisplayController {
  start(): Promise<void>;
  stop(): Promise<void>;
  /** Applies one channel state. Exposed so a test — and the preview — can drive it directly. */
  apply(state: DisplayChannelStateView): Promise<void>;
  diagnostics(): DisplayDiagnostics;
}

export function createDisplayController(options: DisplayControllerOptions): DisplayController {
  const now = options.now ?? (() => Date.now());
  const setTimer =
    options.setTimer ??
    ((handler: () => void, delayMs: number) => {
      return setTimeout(handler, delayMs);
    });
  const clearTimer = options.clearTimer ?? ((handle: unknown) => clearTimeout(handle as never));
  const store = options.store ?? createBrowserStore();
  const media = options.media ?? createBrowserMediaCache();
  const telemetry = options.telemetry !== false;

  let stage: SceneStage | undefined;
  let session: DisplaySessionView | undefined;
  let subscription: { close(): void } | undefined;
  /** Identifies the one subscription whose callbacks may still act. */
  let activeSubscription: symbol | undefined;
  let heartbeatHandle: unknown;
  let refreshHandle: unknown;
  let stopped = false;
  let online = false;
  let renderedSelectionId: string | undefined;
  /** The assignment the frame on screen came from. A frame is only ever kept for its own assignment. */
  let frameAssignment: string | undefined;
  let cachedAssetCount = 0;
  let lastError: { code: string; detail: string | null } | undefined;
  let appliedRevision = -1;
  let appliedSelectionRevision: number | null = null;
  let lastState: DisplayChannelStateView | undefined;
  let snapshot: OfflineSnapshot | undefined;
  let offlineActive = false;
  let offlineHandle: unknown;
  /** Retries, each on its own backoff. A display has nobody to press Retry, so none of them give up;
   * each resets once its request works again. */
  let sessionHandle: unknown;
  let sessionAttempt = 0;
  /** One registration in flight at a time. A refresh and a heartbeat can both discover that this
   * viewer was removed from the roster; registering twice would open two realtime subscriptions and
   * two heartbeat timers for one screen. */
  let registering = false;
  /** Consecutive times this screen found itself removed from the roster without a working fetch in
   * between. Resets once a state fetch succeeds. */
  let rosterAttempt = 0;
  let refreshAttempt = 0;
  let realtimeHandle: unknown;
  let realtimeAttempt = 0;
  /** Selections this display has tried and failed to render. A broken item is skipped rather than
   * retried in a tight loop, which is what keeps one bad slide from becoming a flicker. */
  const unusable = new Set<string>();
  /** The ones of these that failed without a network. With one they get another try: a picture that
   * was not stored can be fetched again. */
  const undrawnOffline = new Set<string>();
  /** Moves on with every state and every offline step. Fetching a slide's bytes takes time, and one
   * that was asked for earlier but arrives later must not go over the newer slide. */
  let renderTurn = 0;
  /** The fetches under way, by stable key. A slide that stopped waiting for one leaves it running, and
   * whoever asks for the same bytes next joins it: a second copy would take away the local address the
   * first one gave out. */
  const downloads = new Map<string, Promise<string | undefined>>();
  /** The removal of unneeded bytes under way, or the last one. A lookup waits for it, so it is never
   * given the address of bytes that are about to go. */
  let removal: Promise<void> = Promise.resolve();

  function report(): void {
    // A quiet, honest state on the root, which the display renders as a small corner indicator. A
    // screen whose switch was rebooted must not blank a lobby wall to say so.
    (options.root as HTMLElement).dataset.offline = offlineActive ? "true" : "false";
    options.onDiagnostics?.(diagnostics());
  }

  function diagnostics(): DisplayDiagnostics {
    return {
      blackout: lastState?.playback.blackout ?? snapshot?.playback.blackout ?? false,
      cachedAssetCount,
      channelId: session?.channelId,
      lastError,
      offline: offlineActive,
      offlineReady:
        snapshot !== undefined && cachedAssetCount >= 0 && snapshot.selections.length > 0,
      online,
      renderedKey: stage?.currentKey(),
      renderedSelectionId,
      slate: (options.root as HTMLElement).dataset.slate === "true",
      unusableSelectionIds: [...unusable],
      viewerId: session?.viewerId,
    };
  }

  /** Identifies an assignment: the channel, within its group. */
  function assignmentOf(channel: { readonly id: string; readonly groupId: string }): string {
    return `${channel.groupId}/${channel.id}`;
  }

  function recordError(code: string, detail: string | null = null): void {
    lastError = { code, detail };
    report();
  }

  async function viewerKey(): Promise<string> {
    const existing = await store.read<string>(VIEWER_KEY_STORAGE);
    if (typeof existing === "string" && existing.length >= 8) {
      return existing;
    }
    // A display's identity is its own and persists across reboots, so a television that restarts is
    // recognized as the same screen rather than filling the roster with ghosts.
    const created =
      options.newViewerKey?.() ??
      `viewer-${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;
    await store.write(VIEWER_KEY_STORAGE, created);
    return created;
  }

  /** Caches a native image's bytes under a **stable** key, and prefers the cached copy when it
   * exists. A delivery URL is signed and changes on every refresh; the bytes do not. */
  async function localUrlFor(selection: SceneSelection): Promise<string | undefined> {
    if (selection.renderer.kind !== "native-image") {
      return undefined;
    }
    return storedUrlFor(nativeCacheKey(selection), selection.media?.display.url);
  }

  async function storedUrlFor(
    key: string,
    remote: string | undefined,
  ): Promise<string | undefined> {
    if (remote === undefined) {
      return media.find(key);
    }
    let download = downloads.get(key);
    if (download === undefined) {
      download = findOrFetch(key, remote);
      downloads.set(key, download);
    }
    return (await download) ?? remote;
  }

  async function findOrFetch(key: string, remote: string): Promise<string | undefined> {
    await removal;
    try {
      const cached = await media.find(key);
      if (cached !== undefined) {
        return cached;
      }
      const stored = await media.store(key, remote);
      cachedAssetCount = await media.count();
      return stored;
    } finally {
      downloads.delete(key);
      if (!neededKeys().has(key)) {
        // It took so long that no slide wants it any more.
        void removeUnneeded();
      }
    }
  }

  /** What this display must not lose: what the newest state needs, and, until that state is up, what
   * an outage or a restart would resume from. */
  function neededKeys(): ReadonlySet<string> {
    const selections = [
      lastState?.current,
      ...[lastState, snapshot].flatMap((from) =>
        from ? [from.staticHold, ...from.selections] : [],
      ),
    ];
    return new Set(selections.flatMap((selection) => (selection ? mediaKeysOf(selection) : [])));
  }

  /** Lets go of every byte nothing needs. What is needed is decided when the removal begins and not
   * when it was asked for, so one that an older state asked for keeps what a newer one brought. Bytes
   * still arriving are left alone: `findOrFetch` decides about those when they are here. */
  function removeUnneeded(): Promise<void> {
    const earlier = removal;
    removal = (async () => {
      await earlier;
      try {
        await media.prune([...neededKeys(), ...downloads.keys()]);
        cachedAssetCount = await media.count();
      } catch {
        // This display keeps more than it needs, which is the safe direction.
      }
    })();
    return removal;
  }

  /**
   * The pictures of another module's slide that this display has, fetched and stored first when they
   * are new (ADR 0018). Offline it is the same question: a persisted selection carries no address, so
   * only what is already stored comes back. A picture that is missing or slow is left out, and the
   * slide's own renderer decides whether it can do without. A slow one is still stored when it
   * arrives, so a later state has it.
   */
  async function localPicturesFor(selection: SceneSelection): Promise<ScenePictures> {
    const pictures = selection.pictures ?? [];
    if (pictures.length === 0) {
      return {};
    }
    const found = new Map<string, ScenePictures[string]>();
    const fetched = Promise.all(
      pictures.map(async (picture) => {
        const key = pictureCacheKey(selection.providerId, picture);
        const url = await storedUrlFor(key, picture.url).catch(() => undefined);
        if (url !== undefined) {
          found.set(picture.key, { height: picture.height, url, width: picture.width });
        }
      }),
    );
    await new Promise<void>((resolve) => {
      const limit = setTimer(resolve, PICTURE_WAIT_MS);
      void fetched.then(() => {
        clearTimer(limit);
        resolve();
      });
    });
    return Object.fromEntries(found);
  }

  function canMountContribution(contributionId: string): boolean {
    return options.context.contributions
      .list("signage.slide-renderer")
      .some((candidate) => candidate.id === contributionId);
  }

  async function renderSelection(
    selection: SceneSelection,
    state: DisplayChannelStateView,
  ): Promise<void> {
    if (!stage) {
      return;
    }
    if (unusable.has(selection.id)) {
      // Already known broken here. Keep what is on screen rather than trying it again immediately.
      return;
    }
    const context = {
      audienceKey: state.channel.key,
      localNowMs: now(),
      paused: state.playback.transport === "paused",
      remainingMs: state.playback.remainingMs,
      serverNowMs: state.serverNowMs,
    };
    const turn = renderTurn;
    const pictures = await localPicturesFor(selection);
    const request = sceneRequestFor(selection, context, { canMountContribution, pictures });
    if (!request) {
      // Not renderable here — a missing delivery URL, or a renderer the platform did not publish.
      // That is a fact about this display, not a failure of playback.
      unusable.add(selection.id);
      recordError("SLIDE_UNRENDERABLE");
      return;
    }
    if (request.kind === "native-image") {
      const url = await localUrlFor(selection);
      if (url !== undefined) {
        Object.assign(request, { url });
      }
    }
    if (turn !== renderTurn) {
      return;
    }

    const outcome = await stage.show(request);
    if (outcome.kind === "failed") {
      unusable.add(selection.id);
      recordError(outcome.code);
      return;
    }
    if (outcome.kind === "superseded") {
      return;
    }
    renderedSelectionId = selection.id;
    frameAssignment = assignmentOf(state.channel);
    if (lastError !== undefined) {
      lastError = undefined;
    }
    report();
  }

  async function apply(state: DisplayChannelStateView): Promise<void> {
    if (stopped || !stage) {
      return;
    }
    // The server is authoritative the instant it speaks. Any local cursor is abandoned rather than
    // reconciled, and it was never reported anywhere to begin with.
    online = true;
    exitOffline();
    lastState = state;
    // Whatever slide was still being fetched for an earlier state is out of date now.
    renderTurn += 1;
    // The crossfade is an operator setting and arrives with the state, so the stage is told rather
    // than assuming one.
    stage.setCrossfade(state.crossfadeMs);
    appliedRevision = state.playback.revision;
    appliedSelectionRevision = state.playback.selectionRevision;
    // Blackout covers the output; the timeline underneath keeps running and keeps being prepared, so
    // ending it lands on whatever the server says is current rather than on a stale frame.
    stage.setBlackout(state.playback.blackout);

    const target = state.staticHold ?? state.current;
    if (target === null) {
      if (state.playback.emptyBecause === "nothing-now") {
        // Nothing is meant to be on the wall, so it is black. What this screen goes on from without
        // a network is this state too, not whatever played before.
        await takeFrameDown();
        if (lastState !== state) {
          return;
        }
        await persist(state);
        scheduleRefresh(state);
        report();
        return;
      }
      const assignment = assignmentOf(state.channel);
      // Something should be up and can't be fetched, or a new timeline is still being asked. A good
      // frame of *this* assignment stays through the gap; a frame from an assignment this display no
      // longer has is stale content, and comes down. So does one that was taken down or has ended.
      if (frameAssignment !== undefined && frameAssignment !== assignment) {
        await takeFrameDown();
      }
      await takeEndedFrameDown(state.selections, state.serverNowMs);
      if (lastState !== state) {
        return;
      }
      if (state.playback.emptyBecause === "content-failed") {
        showSlateIfEmpty();
      }
      // What an outage or a restart resumes from must be this assignment too, never the old one, and
      // must know what was taken down meanwhile, and that content failed. While a new timeline is
      // still being asked there is no reason yet, and the last one stands.
      const resumed =
        snapshot !== undefined && assignmentOf(snapshot.channel) === assignment
          ? snapshot
          : undefined;
      const { blackout } = state.playback;
      const emptyBecause = state.playback.emptyBecause ?? resumed?.playback.emptyBecause ?? null;
      if (resumed && (emptyBecause !== "content-failed" || hasFrame())) {
        await keep(
          withLatestAnswers(resumed, { blackout, emptyBecause, selections: state.selections }),
        );
      } else if (snapshot !== undefined || emptyBecause !== null) {
        // Content failed and no good frame outlived it, so there is none to go on from either.
        await persist({ ...state, playback: { ...state.playback, emptyBecause } });
      }
      scheduleRefresh(state);
      report();
      return;
    }
    stage.setSlate(false);
    await renderSelection(target, state);
    if (lastState !== state) {
      // A newer state arrived meanwhile. What it stages, prunes, and persists is what counts.
      return;
    }
    if (unusable.has(target.id)) {
      await goWithout(target, state.selections, state.serverNowMs);
      if (lastState !== state) {
        return;
      }
    }
    // Everything else the server sent is staged for later: a reconnect should have nothing left to
    // download, and an outage should have something to continue from. The snapshot is written only
    // once the frame is up, so what a display resumes from is what it actually showed — and the
    // media prune runs after it, so nothing is discarded until its replacement is usable.
    void prefetch(state);
    await persist(state);
    scheduleRefresh(state);
  }

  function hasFrame(): boolean {
    return stage?.currentKey() !== undefined;
  }

  /** Something should be on the wall and can't be, and there is no good frame to keep (ADR 0019). */
  function showSlateIfEmpty(): void {
    if (!hasFrame()) {
      stage?.setSlate(true);
    }
  }

  /** This should be on the wall now and can't be drawn here. If only its newest words can't, it is
   * up already, and stays until its end. */
  async function goWithout(
    selection: SceneSelection,
    selections: readonly SceneSelection[],
    atMs: number,
  ): Promise<void> {
    if (selection.id !== renderedSelectionId) {
      await keepGoodFrameOrSlate(selections, atMs);
    }
  }

  async function keepGoodFrameOrSlate(
    selections: readonly SceneSelection[],
    atMs: number,
  ): Promise<void> {
    const turn = renderTurn;
    await takeEndedFrameDown(selections, atMs);
    if (turn === renderTurn) {
      showSlateIfEmpty();
    }
  }

  /** Leaves the wall black. */
  async function takeFrameDown(): Promise<void> {
    renderedSelectionId = undefined;
    frameAssignment = undefined;
    stage?.setSlate(false);
    await stage?.clear();
  }

  /** The last good frame stays when nothing follows it, but one that was taken down, or whose time is
   * over, is not a good frame. Asked only once its slot has ended: nothing goes mid-slide. */
  async function takeEndedFrameDown(
    selections: readonly SceneSelection[],
    atMs: number,
  ): Promise<void> {
    const shown = selections.find((selection) => selection.id === renderedSelectionId);
    if (shown !== undefined && isOver(shown, atMs)) {
      await takeFrameDown();
    }
  }

  /**
   * Persists the last known good state.
   *
   * Written **after** the frame is on screen, so what a display resumes from is what it actually
   * showed. Delivery URLs are stripped on the way in: one is a bearer capability with an expiry in
   * it, and the bytes live in the media cache under a stable key instead.
   */
  function persist(state: DisplayChannelStateView): Promise<void> {
    const latest = snapshotFrom({
      channel: state.channel,
      crossfadeMs: state.crossfadeMs,
      localNowMs: now(),
      playback: {
        blackout: state.playback.blackout,
        currentSelectionId: state.playback.currentSelectionId,
        currentSlotId: state.playback.currentSlotId,
        deadlineAtMs: state.playback.deadlineAtMs,
        emptyBecause: state.playback.emptyBecause,
        pendingTimelineId: state.playback.pendingTimelineId,
        remainingMs: state.playback.remainingMs,
        revision: state.playback.revision,
        startedAtMs: state.playback.startedAtMs,
        transport: state.playback.transport,
      },
      selections: state.selections,
      serverNowMs: state.serverNowMs,
      staticHold: state.staticHold,
      timeline: state.timeline,
    });
    return keep(latest);
  }

  async function keep(latest: OfflineSnapshot): Promise<void> {
    snapshot = latest;
    try {
      await store.write(SNAPSHOT_STORAGE, latest);
    } catch {
      // Persistence is best effort and never blocks rendering. A display that cannot write still
      // works — online.
    }
  }

  /**
   * Continues from the last authoritative anchor, with no network.
   *
   * Deterministic, arithmetic, and bounded: it replays selections the server already resolved and
   * this display already cached, and it never invents a provider's answer. Its cursor is never
   * reported anywhere — the moment the server speaks again, the server wins.
   */
  async function runOffline(): Promise<void> {
    if (stopped || online || !stage || !snapshot) {
      return;
    }
    offlineActive = true;
    // The crossfade is part of the persisted state too, so a screen that resumes offline fades the
    // way its operator configured rather than the way this file happened to default.
    stage.setCrossfade(snapshot.crossfadeMs);
    // A deliberate blackout is persisted state like any other. Restoring it first means a kiosk that
    // reloads mid-blackout stays black while it reconnects, instead of flashing the hidden frame.
    stage.setBlackout(snapshot.playback.blackout);
    const atMs = serverNowFrom(snapshot, now());
    const evaluation = resolveOffline({ atMs, snapshot, unusableSelectionIds: unusable });
    const resolution = evaluation.resolution;

    if (resolution.kind === "empty") {
      // The timeline is over, or the server's last word was that there is nothing to show: the same
      // black wall as with a network.
      await takeFrameDown();
    } else if (resolution.kind === "hold" && resolution.reason !== "slot-not-over") {
      const isFault =
        snapshot.playback.emptyBecause === "content-failed" ||
        snapshot.selections.some(
          (selection) => unusable.has(selection.id) && !isOver(selection, atMs),
        );
      if (isFault) {
        await keepGoodFrameOrSlate(snapshot.selections, atMs);
      } else {
        await takeEndedFrameDown(snapshot.selections, atMs);
      }
    } else if (resolution.kind !== "hold") {
      await renderOfflineSelection(resolution.selection, atMs);
    }
    // `hold` is deliberate: keep the last good frame and say nothing.

    report();
    scheduleOffline(evaluation.nextBoundaryMs, atMs);
  }

  async function renderOfflineSelection(selection: SceneSelection, atMs: number): Promise<void> {
    if (!stage || !snapshot) {
      return;
    }
    const context = {
      audienceKey: snapshot.channel.key,
      localNowMs: now(),
      paused: snapshot.playback.transport === "paused",
      remainingMs: snapshot.playback.remainingMs,
      serverNowMs: atMs,
    };
    renderTurn += 1;
    const turn = renderTurn;

    let request: ReturnType<typeof sceneRequestFor>;
    if (selection.renderer.kind === "native-image") {
      // Offline, only what is genuinely cached can be painted: a persisted selection carries no
      // delivery URL, deliberately, so the local copy is the only source there is.
      const cached = await media.find(nativeCacheKey(selection));
      request =
        cached === undefined ? undefined : nativeSceneRequestFor(selection, context, cached);
    } else {
      const pictures = await localPicturesFor(selection);
      request = sceneRequestFor(selection, context, { canMountContribution, pictures });
    }
    if (turn !== renderTurn) {
      return;
    }

    const outcome = request === undefined ? undefined : await stage.show(request);
    if (outcome === undefined || outcome.kind === "failed") {
      // Nothing local can draw this, so its slot is skipped. If the server has spoken meanwhile, what
      // it said is what counts.
      if (turn === renderTurn) {
        unusable.add(selection.id);
        undrawnOffline.add(selection.id);
        await goWithout(selection, snapshot.selections, atMs);
      }
      return;
    }
    if (outcome.kind !== "superseded") {
      stage.setSlate(false);
      renderedSelectionId = selection.id;
      frameAssignment = assignmentOf(snapshot.channel);
    }
  }

  function scheduleOffline(boundaryMs: number | null, atMs: number): void {
    if (offlineHandle !== undefined) {
      clearTimer(offlineHandle);
      offlineHandle = undefined;
    }
    if (stopped || online || boundaryMs === null) {
      return;
    }
    offlineHandle = setTimer(
      () => {
        offlineHandle = undefined;
        void runOffline();
      },
      Math.min(MAX_TIMER_MS, Math.max(250, boundaryMs - atMs)),
    );
  }

  function exitOffline(): void {
    offlineActive = false;
    for (const id of undrawnOffline) {
      unusable.delete(id);
    }
    undrawnOffline.clear();
    if (offlineHandle !== undefined) {
      clearTimer(offlineHandle);
      offlineHandle = undefined;
    }
  }

  async function prefetch(state: DisplayChannelStateView): Promise<void> {
    // A held image belongs to no timeline, so it is not among the recent selections.
    const wanted: readonly SceneSelection[] = state.staticHold
      ? [state.staticHold, ...state.selections]
      : state.selections;
    for (const selection of wanted) {
      const needed = neededKeys();
      if (!mediaKeysOf(selection).some((key) => needed.has(key))) {
        // Nothing to fetch, or a newer state arrived that has no use for it.
        continue;
      }
      try {
        await localUrlFor(selection);
        await localPicturesFor(selection);
      } catch {
        // A slide that cannot be pre-cached is simply not pre-cached. It will be tried again when it
        // is actually needed, and the frame on screen is unaffected.
      }
    }
    // Superseded bytes are removed **only now**, after everything this state needs is present: a
    // prune that ran first could leave a screen with less than it had.
    await removeUnneeded();
    report();
  }

  function scheduleRefresh(state: DisplayChannelStateView): void {
    if (refreshHandle !== undefined) {
      clearTimer(refreshHandle);
      refreshHandle = undefined;
    }
    if (stopped) {
      return;
    }
    // Just after the current slot's deadline, so a missed realtime message costs one late
    // transition rather than a stuck screen; and never longer than the safety-net interval.
    const untilDeadline =
      state.playback.deadlineAtMs === null
        ? REFRESH_INTERVAL_MS
        : Math.max(250, state.playback.deadlineAtMs - state.serverNowMs + 250);
    refreshHandle = setTimer(
      () => {
        refreshHandle = undefined;
        void refresh();
      },
      Math.min(REFRESH_INTERVAL_MS, untilDeadline),
    );
  }

  async function refresh(): Promise<void> {
    if (stopped || !session) {
      return;
    }
    const viewerId = session.viewerId;
    try {
      // Asked by viewer, not by channel: the server resolves where this screen is assigned *now*,
      // so a reassignment or a deleted channel reaches a display that is already running.
      const response = await options.context.api.request(`viewers/${viewerId}/display-state`);
      if (await removedFromRoster(response)) {
        // This screen was removed from the roster. It registers again with the identity it keeps,
        // and keeps its frame meanwhile.
        reregister(viewerId);
        return;
      }
      if (!response.ok) {
        await refreshFailed();
        return;
      }
      const state = (await response.json()) as DisplayChannelStateView;
      refreshAttempt = 0;
      rosterAttempt = 0;
      adoptAssignment(state.channel);
      await apply(state);
    } catch {
      await refreshFailed();
    }
  }

  /** The server's answer about where this screen belongs wins, exactly as its playback state does. */
  function adoptAssignment(channel: DisplayChannelStateView["channel"]): void {
    if (!session || (session.channelId === channel.id && session.groupId === channel.groupId)) {
      return;
    }
    session = {
      ...session,
      channelId: channel.id,
      channelKey: channel.key,
      groupId: channel.groupId,
    };
  }

  /**
   * Only Signage's own "no such viewer" means the roster entry is gone. Any other 404 — a proxy, a
   * route this server does not have — is an ordinary failure, retried with backoff like the rest;
   * treating it as removal would re-register in a loop.
   */
  async function removedFromRoster(response: Response): Promise<boolean> {
    if (response.status !== 404) {
      return false;
    }
    const body = (await response
      .clone()
      .json()
      .catch(() => null)) as { code?: unknown } | null;
    return body?.code === "SIGNAGE_NOT_FOUND";
  }

  /** Drops a session the server no longer recognizes and registers again, once, on backoff. */
  function reregister(viewerId: string): void {
    if (stopped || session?.viewerId !== viewerId) {
      return;
    }
    endSession();
    // Backed off as well: a server that keeps forgetting this screen the moment it registers must
    // cost a request a minute, not a tight loop.
    const delay = rosterAttempt === 0 ? 0 : displayRetryDelayMs(rosterAttempt);
    rosterAttempt += 1;
    if (delay === 0) {
      void register();
      return;
    }
    sessionHandle = setTimer(() => {
      sessionHandle = undefined;
      void register();
    }, delay);
  }

  /** Releases everything a registration started: realtime, heartbeats, and pending retries. */
  function endSession(): void {
    session = undefined;
    activeSubscription = undefined;
    subscription?.close();
    subscription = undefined;
    if (heartbeatHandle !== undefined) {
      clearInterval(heartbeatHandle as never);
      heartbeatHandle = undefined;
    }
    if (realtimeHandle !== undefined) {
      clearTimer(realtimeHandle);
      realtimeHandle = undefined;
    }
  }

  /**
   * The server is unreachable, or answered with an error. The frame stays and local continuation
   * takes over — nothing about a network failure belongs on a lobby wall — and the refresh is tried
   * again on its own, because a realtime message that would otherwise prompt it may never come.
   */
  async function refreshFailed(): Promise<void> {
    online = false;
    await runOffline();
    if (stopped) {
      return;
    }
    if (refreshHandle !== undefined) {
      clearTimer(refreshHandle);
    }
    refreshHandle = setTimer(() => {
      refreshHandle = undefined;
      void refresh();
    }, displayRetryDelayMs(refreshAttempt));
    refreshAttempt += 1;
  }

  /**
   * Registers this display, and keeps trying until it can.
   *
   * Until it has registered, a display continues from its own persisted state, honestly marked as
   * offline. The first registration that works brings it live — realtime, heartbeats, and fresh
   * state — exactly as if it had worked the first time.
   */
  async function register(): Promise<void> {
    if (stopped || session || registering) {
      return;
    }
    registering = true;
    let registered: DisplaySessionView | undefined;
    try {
      registered = await requestSession();
    } finally {
      registering = false;
    }
    if (stopped || session) {
      return;
    }
    if (!registered) {
      online = false;
      report();
      sessionHandle = setTimer(() => {
        sessionHandle = undefined;
        void register();
      }, displayRetryDelayMs(sessionAttempt));
      sessionAttempt += 1;
      return;
    }
    sessionAttempt = 0;
    session = registered;
    online = true;
    subscribe();
    heartbeatHandle = setInterval(
      () => void heartbeat(),
      registered.heartbeatIntervalMs,
    ) as unknown;
    await refresh();
    void heartbeat();
    report();
  }

  async function requestSession(): Promise<DisplaySessionView | undefined> {
    let registered: DisplaySessionView | undefined;
    try {
      const response = await options.context.api.request("viewers/session", {
        body: JSON.stringify({ viewerKey: await viewerKey() }),
        headers: { "content-type": "application/json" },
        method: "POST",
      });
      if (response.ok) {
        // Read, not cast: a registration the display cannot understand is no registration, and is
        // tried again like any other failure.
        const parsed = parseViewerSessionResponse(await response.json());
        registered = parsed.ok ? parsed.value : undefined;
      }
    } catch {
      registered = undefined;
    }
    return registered;
  }

  /**
   * Subscribes to the display's realtime channel, and again whenever the host reports that a
   * subscription has ended for good. The host retries ordinary disconnects itself; a stream that
   * is refused outright ends, and until this resubscribes the display would only learn of changes
   * at its next slot deadline.
   */
  function subscribe(): void {
    if (stopped || !session) {
      return;
    }
    // Only the newest subscription may act. Closing the old one can report "closed" synchronously,
    // and that report must not schedule a second resubscription on top of this one.
    const token = Symbol("subscription");
    activeSubscription = token;
    subscription?.close();
    subscription = options.context.realtime.subscribe("display-state", {
      onSnapshot: (state) => {
        if (activeSubscription === token) {
          onRealtime(state);
        }
      },
      onStatus: (status) => {
        if (activeSubscription !== token) {
          return;
        }
        online = status === "connected";
        if (status === "connected") {
          realtimeAttempt = 0;
        } else if (status === "closed" && !stopped && realtimeHandle === undefined) {
          realtimeHandle = setTimer(() => {
            realtimeHandle = undefined;
            subscribe();
          }, displayRetryDelayMs(realtimeAttempt));
          realtimeAttempt += 1;
        }
        report();
      },
      onUpdate: (state) => {
        if (activeSubscription === token) {
          onRealtime(state);
        }
      },
    });
  }

  async function heartbeat(): Promise<void> {
    if (stopped || !session || !telemetry) {
      return;
    }
    try {
      // Built as the shared message type, which is the same type the route parses with.
      const report: DisplayHeartbeat = {
        cachedAssetCount,
        error: lastError === undefined ? null : { code: lastError.code, detail: lastError.detail },
        offlineReady: snapshot !== undefined && snapshot.selections.length > 0,
        reportedContributionId:
          lastState?.current?.renderer.kind === "contribution"
            ? lastState.current.renderer.contributionId
            : null,
        reportedPlaybackRevision: appliedRevision >= 0 ? appliedRevision : null,
        reportedProviderId: lastState?.current?.providerId ?? null,
        reportedSelectionId: renderedSelectionId ?? null,
        reportedTimelineId: lastState?.playback.activeTimelineId ?? null,
      };
      const viewerId = session.viewerId;
      const response = await options.context.api.request(`viewers/${viewerId}/heartbeat`, {
        body: JSON.stringify(report),
        headers: { "content-type": "application/json" },
        method: "POST",
      });
      if (await removedFromRoster(response)) {
        reregister(viewerId);
        return;
      }
      if (!response.ok) {
        return;
      }
      // The heartbeat is also how a screen learns it was reassigned while its slot is long, paused,
      // or held — times when no state fetch is otherwise due.
      const assigned = assignedChannelOf(await response.json().catch(() => undefined));
      if (
        assigned !== undefined &&
        session?.viewerId === viewerId &&
        assigned !== session.channelId
      ) {
        void refresh();
      }
    } catch {
      // Telemetry is best effort and never affects what is on screen.
    }
  }

  return {
    apply,
    diagnostics,

    async start(): Promise<void> {
      stopped = false;
      stage = createSceneStage({
        crossfadeMs: 1000,
        ...(options.decodeImage ? { decodeImage: options.decodeImage } : {}),
        mountContribution: async ({ container, contributionId, input }) => {
          // The platform loads, verifies, and mounts the renderer. Signage hands it identity and its
          // own opaque input, and receives a handle — never a URL, and never the module's code.
          const mounted = await options.context.contributions.mount({
            container,
            contributionId,
            input: input as never,
          });
          return {
            unmount: () => mounted.unmount(),
            update: (next: unknown) => mounted.update(next as never),
          };
        },
        root: options.root,
        setTimer,
      });

      // A frame from the last known good state goes up before the first request returns, so a
      // reload during a service does not stare at black while a fetch completes.
      try {
        const restored = await store.read<OfflineSnapshot>(SNAPSHOT_STORAGE);
        if (restored?.version === 1) {
          snapshot = restored;
          await runOffline();
        }
      } catch {
        // Nothing persisted, or nothing readable. The display simply starts from the server.
      }

      if (telemetry) {
        await register();
      }
      report();
    },

    async stop(): Promise<void> {
      stopped = true;
      activeSubscription = undefined;
      subscription?.close();
      subscription = undefined;
      if (heartbeatHandle !== undefined) {
        clearInterval(heartbeatHandle as never);
        heartbeatHandle = undefined;
      }
      if (refreshHandle !== undefined) {
        clearTimer(refreshHandle);
        refreshHandle = undefined;
      }
      for (const handle of [sessionHandle, realtimeHandle]) {
        if (handle !== undefined) {
          clearTimer(handle);
        }
      }
      sessionHandle = undefined;
      realtimeHandle = undefined;
      exitOffline();
      await stage?.destroy();
      stage = undefined;
      // After the stage is gone, so nothing on screen still points at a released URL.
      media.release();
    },
  };

  /**
   * A realtime frame carries compact authoritative state and revisions, never content. A revision
   * this display has not applied means "fetch the state you are authorized for", which is what
   * closes the GET-then-subscribe race without a second transport (ADR 0005).
   */
  function onRealtime(payload: unknown): void {
    if (stopped || !session) {
      return;
    }
    // Checked at run time as well as typed: realtime state is the platform's transport, and a frame
    // this display cannot read is simply not one it acts on.
    const groups = (payload as { groups?: readonly Partial<DisplayRealtimeGroup>[] } | null)
      ?.groups;
    if (!Array.isArray(groups)) {
      return;
    }
    const mine = groups.find((group) => group.groupId === session?.groupId);
    if (!mine) {
      return;
    }
    online = true;
    const revision = typeof mine.revision === "number" ? mine.revision : -1;
    const selectionRevision =
      typeof mine.selectionRevision === "number" ? mine.selectionRevision : null;
    if (revision === appliedRevision && selectionRevision === appliedSelectionRevision) {
      return;
    }
    void refresh();
  }
}
