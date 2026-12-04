import { randomUUID } from "node:crypto";
import { SIGNAGE_HEX_COLOR } from "../../shared/settings.js";
import { SignageError } from "../errors.js";
import {
  type NewStoredProviderSource,
  type NewStoredSlot,
  type SignageStore,
  SignageStoreConflict,
  type SlotChanges,
  type StoredSlotPresentation,
  type StoredTimelineDetail,
  type TimelineChanges,
} from "../store/types.js";

/**
 * Timeline, source, and slot management.
 *
 * The rules that matter are here rather than in the routes, because they are decisions rather than
 * transport: what a duplicate copies and what it deliberately does not, when an edit is a no-op,
 * and what a delete refuses.
 */

/** Bounds an operator can actually hit. Generous for a real church, small enough that a timeline
 * stays something a person can read. */
export const SIGNAGE_TIMELINE_LIMITS = Object.freeze({
  maxNameLength: 120,
  maxSlotDurationMs: 3_600_000,
  maxSlotsPerTimeline: 200,
  maxSourcesPerTimeline: 50,
  minSlotDurationMs: 1000,
});

export interface TimelineIdentitySource {
  /** Overridable so a test can pin identity. Production takes fresh UUIDs. */
  readonly newId?: () => string;
}

function nextId(input: TimelineIdentitySource): string {
  return (input.newId ?? randomUUID)();
}

function requireInterval(from: Date | null | undefined, until: Date | null | undefined): void {
  if (from && until && from.getTime() >= until.getTime()) {
    // Half-open `[from, until)`: an empty or inverted window is a mistake an operator wants to hear
    // about now rather than discover as a slot that never appears.
    throw new SignageError("SIGNAGE_INVALID_REQUEST", { field: "eligibility" });
  }
}

function normalizePresentation(
  input: Partial<StoredSlotPresentation> | undefined,
): StoredSlotPresentation {
  const presentation: StoredSlotPresentation = {
    backgroundColor: input?.backgroundColor ?? null,
    backgroundDarkened: input?.backgroundDarkened ?? null,
    backgroundMode: input?.backgroundMode ?? null,
    blurPixels: input?.blurPixels ?? null,
    foregroundShadow: input?.foregroundShadow ?? null,
  };
  if (
    presentation.backgroundColor !== null &&
    !SIGNAGE_HEX_COLOR.test(presentation.backgroundColor)
  ) {
    throw new SignageError("SIGNAGE_INVALID_REQUEST", { field: "backgroundColor" });
  }
  if (
    presentation.blurPixels !== null &&
    (!Number.isSafeInteger(presentation.blurPixels) ||
      presentation.blurPixels < 0 ||
      presentation.blurPixels > 120)
  ) {
    throw new SignageError("SIGNAGE_INVALID_REQUEST", { field: "blurPixels" });
  }
  return presentation;
}

export interface CreateTimelineInput extends TimelineIdentitySource {
  readonly store: SignageStore;
  readonly name: string;
  readonly description?: string | null;
  readonly eligibleFrom?: Date | null;
  readonly eligibleUntil?: Date | null;
}

export async function createTimeline(input: CreateTimelineInput): Promise<StoredTimelineDetail> {
  requireInterval(input.eligibleFrom, input.eligibleUntil);
  const id = nextId(input);
  await input.store.createTimeline({
    slots: [],
    sources: [],
    timeline: {
      description: input.description ?? null,
      eligibleFrom: input.eligibleFrom ?? null,
      eligibleUntil: input.eligibleUntil ?? null,
      id,
      name: input.name,
    },
  });
  return requireTimeline(input.store, id);
}

export async function requireTimeline(
  store: SignageStore,
  timelineId: string,
): Promise<StoredTimelineDetail> {
  const detail = await store.findTimeline(timelineId);
  if (!detail) {
    throw new SignageError("SIGNAGE_NOT_FOUND");
  }
  return detail;
}

/**
 * Duplicates a timeline, and gives every copied source a **new selection scope**.
 *
 * That is the one non-obvious decision here, and it is deliberate. A duplicate is a separate
 * program: an operator copying "Sunday Morning" to make "Sunday Evening" expects the two to rotate
 * independently, and a shared scope would make the evening loop continue wherever the morning one
 * happened to be. Slot ids are new for the same reason — history belongs to the timeline that
 * actually played.
 */
export async function duplicateTimeline(input: {
  readonly store: SignageStore;
  readonly timelineId: string;
  readonly name: string;
  readonly newId?: () => string;
}): Promise<StoredTimelineDetail> {
  const original = await requireTimeline(input.store, input.timelineId);
  const newId = input.newId ?? randomUUID;
  const timelineId = newId();
  const sourceIds = new Map<string, string>();

  const sources: NewStoredProviderSource[] = original.sources.map((source) => {
    const id = newId();
    sourceIds.set(source.id, id);
    return {
      id,
      label: source.label,
      providerId: source.providerId,
      // A new rotation, not a continuation of the original's.
      selectionScope: newId(),
      sourceId: source.sourceId,
      timelineId,
    };
  });

  const slots: NewStoredSlot[] = original.slots.map((slot) => ({
    durationOverrideMs: slot.durationOverrideMs,
    eligibleFrom: slot.eligibleFrom,
    eligibleUntil: slot.eligibleUntil,
    enabled: slot.enabled,
    id: newId(),
    itemId: slot.itemId,
    kind: slot.kind,
    presentation: slot.presentation,
    providerId: slot.providerId,
    sourceId: slot.sourceId === null ? null : (sourceIds.get(slot.sourceId) ?? null),
    timelineId,
  }));

  await input.store.createTimeline({
    slots,
    sources,
    timeline: {
      description: original.timeline.description,
      eligibleFrom: original.timeline.eligibleFrom,
      eligibleUntil: original.timeline.eligibleUntil,
      id: timelineId,
      name: input.name,
    },
  });
  return requireTimeline(input.store, timelineId);
}

export async function updateTimeline(input: {
  readonly store: SignageStore;
  readonly timelineId: string;
  readonly changes: TimelineChanges;
}): Promise<StoredTimelineDetail> {
  const current = await requireTimeline(input.store, input.timelineId);
  const changes: TimelineChanges = {};
  const timeline = current.timeline;

  if (input.changes.name !== undefined && input.changes.name !== timeline.name) {
    Object.assign(changes, { name: input.changes.name });
  }
  if (
    input.changes.description !== undefined &&
    input.changes.description !== timeline.description
  ) {
    Object.assign(changes, { description: input.changes.description });
  }
  for (const field of ["eligibleFrom", "eligibleUntil"] as const) {
    const next = input.changes[field];
    if (next !== undefined && (next?.getTime() ?? null) !== (timeline[field]?.getTime() ?? null)) {
      Object.assign(changes, { [field]: next });
    }
  }

  // An exact no-op writes nothing and — crucially — does not bump the revision, so a client polling
  // on revision is not woken by an operator saving a form they did not change.
  if (Object.keys(changes).length === 0) {
    return current;
  }
  requireInterval(
    changes.eligibleFrom === undefined ? timeline.eligibleFrom : changes.eligibleFrom,
    changes.eligibleUntil === undefined ? timeline.eligibleUntil : changes.eligibleUntil,
  );
  await input.store.updateTimeline(input.timelineId, changes);
  return requireTimeline(input.store, input.timelineId);
}

/**
 * Deletes a timeline, and refuses while playback still points at it.
 *
 * A timeline deleted out from under a running channel group would blank a wall mid-service. Refusing
 * with counts is something an operator can act on: activate something else first.
 */
export async function deleteTimeline(input: {
  readonly store: SignageStore;
  readonly timelineId: string;
}): Promise<void> {
  await requireTimeline(input.store, input.timelineId);
  const usage = await input.store.timelineUsage(input.timelineId);
  if (usage.activeGroups > 0 || usage.pendingGroups > 0 || usage.scheduledGroups > 0) {
    throw new SignageError("SIGNAGE_CONFLICT", {
      activeGroups: usage.activeGroups,
      pendingGroups: usage.pendingGroups,
      scheduledGroups: usage.scheduledGroups,
    });
  }
  await input.store.deleteTimeline(input.timelineId);
}

export async function addProviderSource(input: {
  readonly store: SignageStore;
  readonly timelineId: string;
  readonly providerId: string;
  readonly sourceId: string;
  readonly label: string;
  readonly newId?: () => string;
}): Promise<StoredTimelineDetail> {
  const detail = await requireTimeline(input.store, input.timelineId);
  if (detail.sources.length >= SIGNAGE_TIMELINE_LIMITS.maxSourcesPerTimeline) {
    throw new SignageError("SIGNAGE_CONFLICT", {
      maxSources: SIGNAGE_TIMELINE_LIMITS.maxSourcesPerTimeline,
    });
  }
  const newId = input.newId ?? randomUUID;
  await input.store.addSource({
    id: newId(),
    label: input.label,
    providerId: input.providerId,
    // Generated here, stable forever, and deliberately not derived from the timeline or slot id:
    // either would silently reset a provider's rotation when an operator renamed or reordered
    // something (ADR 0003).
    selectionScope: newId(),
    sourceId: input.sourceId,
    timelineId: input.timelineId,
  });
  return requireTimeline(input.store, input.timelineId);
}

export async function removeProviderSource(input: {
  readonly store: SignageStore;
  readonly timelineId: string;
  readonly sourceId: string;
}): Promise<StoredTimelineDetail> {
  const detail = await requireTimeline(input.store, input.timelineId);
  if (!detail.sources.some((source) => source.id === input.sourceId)) {
    throw new SignageError("SIGNAGE_NOT_FOUND");
  }
  await input.store.removeSource(input.sourceId);
  return requireTimeline(input.store, input.timelineId);
}

export interface AddSlotInput extends TimelineIdentitySource {
  readonly store: SignageStore;
  readonly timelineId: string;
  readonly position?: number | undefined;
  readonly enabled?: boolean | undefined;
  readonly durationOverrideMs?: number | null | undefined;
  readonly eligibleFrom?: Date | null | undefined;
  readonly eligibleUntil?: Date | null | undefined;
  readonly presentation?: Partial<StoredSlotPresentation> | undefined;
  /** Exactly one of these two shapes. */
  readonly source?: { readonly sourceId: string } | undefined;
  readonly pinned?: { readonly providerId: string; readonly itemId: string } | undefined;
}

export async function addSlot(input: AddSlotInput): Promise<StoredTimelineDetail> {
  const detail = await requireTimeline(input.store, input.timelineId);
  if (detail.slots.length >= SIGNAGE_TIMELINE_LIMITS.maxSlotsPerTimeline) {
    throw new SignageError("SIGNAGE_CONFLICT", {
      maxSlots: SIGNAGE_TIMELINE_LIMITS.maxSlotsPerTimeline,
    });
  }
  if ((input.source === undefined) === (input.pinned === undefined)) {
    // A slot is a provider source or a pinned item. Both or neither is not a slot.
    throw new SignageError("SIGNAGE_INVALID_REQUEST", { field: "kind" });
  }
  if (input.source && !detail.sources.some((source) => source.id === input.source?.sourceId)) {
    // A slot may only reference a source configured on its own timeline.
    throw new SignageError("SIGNAGE_INVALID_REQUEST", { field: "sourceId" });
  }
  if (
    input.durationOverrideMs !== undefined &&
    input.durationOverrideMs !== null &&
    (!Number.isSafeInteger(input.durationOverrideMs) ||
      input.durationOverrideMs < SIGNAGE_TIMELINE_LIMITS.minSlotDurationMs ||
      input.durationOverrideMs > SIGNAGE_TIMELINE_LIMITS.maxSlotDurationMs)
  ) {
    throw new SignageError("SIGNAGE_INVALID_REQUEST", { field: "durationOverrideMs" });
  }
  requireInterval(input.eligibleFrom, input.eligibleUntil);

  await input.store.addSlot(
    {
      durationOverrideMs: input.durationOverrideMs ?? null,
      eligibleFrom: input.eligibleFrom ?? null,
      eligibleUntil: input.eligibleUntil ?? null,
      enabled: input.enabled ?? true,
      id: nextId(input),
      itemId: input.pinned?.itemId ?? null,
      kind: input.source ? "provider-source" : "pinned-item",
      presentation: normalizePresentation(input.presentation),
      providerId: input.pinned?.providerId ?? null,
      sourceId: input.source?.sourceId ?? null,
      timelineId: input.timelineId,
    },
    input.position,
  );
  return requireTimeline(input.store, input.timelineId);
}

export async function updateSlot(input: {
  readonly store: SignageStore;
  readonly timelineId: string;
  readonly slotId: string;
  readonly changes: SlotChanges;
}): Promise<StoredTimelineDetail> {
  const detail = await requireTimeline(input.store, input.timelineId);
  const slot = detail.slots.find((candidate) => candidate.id === input.slotId);
  if (!slot) {
    throw new SignageError("SIGNAGE_NOT_FOUND");
  }
  const changes: SlotChanges = {};
  if (input.changes.enabled !== undefined && input.changes.enabled !== slot.enabled) {
    Object.assign(changes, { enabled: input.changes.enabled });
  }
  if (
    input.changes.durationOverrideMs !== undefined &&
    input.changes.durationOverrideMs !== slot.durationOverrideMs
  ) {
    const value = input.changes.durationOverrideMs;
    if (
      value !== null &&
      (!Number.isSafeInteger(value) ||
        value < SIGNAGE_TIMELINE_LIMITS.minSlotDurationMs ||
        value > SIGNAGE_TIMELINE_LIMITS.maxSlotDurationMs)
    ) {
      throw new SignageError("SIGNAGE_INVALID_REQUEST", { field: "durationOverrideMs" });
    }
    Object.assign(changes, { durationOverrideMs: value });
  }
  for (const field of ["eligibleFrom", "eligibleUntil"] as const) {
    const next = input.changes[field];
    if (next !== undefined && (next?.getTime() ?? null) !== (slot[field]?.getTime() ?? null)) {
      Object.assign(changes, { [field]: next });
    }
  }
  if (input.changes.itemId !== undefined && input.changes.itemId !== slot.itemId) {
    if (slot.kind !== "pinned-item") {
      throw new SignageError("SIGNAGE_INVALID_REQUEST", { field: "itemId" });
    }
    Object.assign(changes, { itemId: input.changes.itemId });
  }
  if (input.changes.presentation) {
    const merged = normalizePresentation({ ...slot.presentation, ...input.changes.presentation });
    const changed = (Object.keys(merged) as (keyof StoredSlotPresentation)[]).some(
      (key) => merged[key] !== slot.presentation[key],
    );
    if (changed) {
      Object.assign(changes, { presentation: merged });
    }
  }

  if (Object.keys(changes).length === 0) {
    return detail;
  }
  requireInterval(
    changes.eligibleFrom === undefined ? slot.eligibleFrom : changes.eligibleFrom,
    changes.eligibleUntil === undefined ? slot.eligibleUntil : changes.eligibleUntil,
  );
  await input.store.updateSlot(input.slotId, changes);
  return requireTimeline(input.store, input.timelineId);
}

export async function removeSlot(input: {
  readonly store: SignageStore;
  readonly timelineId: string;
  readonly slotId: string;
}): Promise<StoredTimelineDetail> {
  const detail = await requireTimeline(input.store, input.timelineId);
  if (!detail.slots.some((slot) => slot.id === input.slotId)) {
    throw new SignageError("SIGNAGE_NOT_FOUND");
  }
  await input.store.removeSlot(input.slotId);
  return requireTimeline(input.store, input.timelineId);
}

export async function reorderSlots(input: {
  readonly store: SignageStore;
  readonly timelineId: string;
  readonly orderedSlotIds: readonly string[];
}): Promise<StoredTimelineDetail> {
  await requireTimeline(input.store, input.timelineId);
  try {
    await input.store.reorderSlots(input.timelineId, input.orderedSlotIds);
  } catch (error) {
    if (error instanceof SignageStoreConflict) {
      // The order was not exactly this timeline's current slots. Refusing is what makes a reorder
      // unable to lose a slot, duplicate one, or leave a hole in the pattern.
      throw new SignageError("SIGNAGE_INVALID_REQUEST", { field: "slotIds" });
    }
    throw error;
  }
  return requireTimeline(input.store, input.timelineId);
}
