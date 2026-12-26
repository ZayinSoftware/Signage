/**
 * The arithmetic of authoritative playback (ADR 0005).
 *
 * Import-free, and compiled into **both** halves of the module on purpose: the server reconciles a
 * channel group's clock with these functions, and a disconnected display continues from its last
 * authoritative anchor with the *same* functions. Two implementations of this would drift, and the
 * drift would only ever be visible on a wall, hours into an outage, with nobody watching.
 *
 * Three properties are what this file exists to guarantee, and each is the one a naive
 * implementation loses:
 *
 * 1. **Absolute instants, never a countdown.** A slot has a start and a deadline; a timer is only a
 *    hint about when to look again.
 * 2. **Reconcile forward from the previous authoritative deadline**, never from "now". A callback
 *    that fired 40 ms late costs 40 ms once, not 40 ms on every slide for the rest of the day.
 * 3. **Catch up by arithmetic.** A screen that was off for a week must not step through a week of
 *    slides — and must not consume a provider's rotation doing it.
 */

/** One slot, reduced to exactly what timing needs. */
export interface TimingSlot {
  readonly id: string;
  readonly position: number;
  readonly enabled: boolean;
  /** Half-open `[from, until)`, in absolute epoch milliseconds. */
  readonly eligibleFromMs: number | null;
  readonly eligibleUntilMs: number | null;
  /**
   * What this slot is *expected* to last, from its own override, its provider's registered default,
   * or the native-image default.
   *
   * An estimate, deliberately: the real duration of a provider slot is only known once the provider
   * has resolved, and resolving thousands of times to catch up is exactly what this file avoids. The
   * estimate decides how far to skip; the resolution decides the deadline of the slot actually
   * landed on.
   */
  readonly estimatedDurationMs: number;
}

export interface TimingTimeline {
  readonly id: string;
  readonly eligibleFromMs: number | null;
  readonly eligibleUntilMs: number | null;
  /** In position order. */
  readonly slots: readonly TimingSlot[];
}

/** Where a channel group's clock currently is. */
export interface TimingCursor {
  readonly slotId: string | null;
  readonly startedAtMs: number | null;
  readonly deadlineAtMs: number | null;
}

export type TimingAdvance =
  /** The current slot is still running. Nothing to do until its deadline. */
  | { readonly kind: "hold" }
  /** Move to this slot, starting exactly here. */
  | {
      readonly kind: "advance";
      readonly slotId: string;
      readonly startedAtMs: number;
      readonly deadlineAtMs: number;
      /** How many slot boundaries were crossed to get here. Zero for an ordinary transition; large
       * after an outage, and reported so a caller can tell "the next slide" from "catching up". */
      readonly skipped: number;
    }
  /** Nothing in this timeline is eligible right now. */
  | { readonly kind: "empty" };

/** A safety limit on any walk. Reaching it means a bug, not a legitimate schedule, and stopping is
 * better than spinning on a wall. */
export const TIMING_TRANSITION_LIMIT = 10_000;

export function isTimelineEligible(timeline: TimingTimeline, atMs: number): boolean {
  if (timeline.eligibleFromMs !== null && atMs < timeline.eligibleFromMs) {
    return false;
  }
  return timeline.eligibleUntilMs === null || atMs < timeline.eligibleUntilMs;
}

/** Half-open `[from, until)`: eligible exactly at `from`, ineligible exactly at `until`. It is the
 * only convention under which two adjacent windows neither overlap nor leave a gap. */
export function isSlotEligible(slot: TimingSlot, atMs: number): boolean {
  if (!slot.enabled) {
    return false;
  }
  if (slot.eligibleFromMs !== null && atMs < slot.eligibleFromMs) {
    return false;
  }
  return slot.eligibleUntilMs === null || atMs < slot.eligibleUntilMs;
}

export function eligibleSlots(timeline: TimingTimeline, atMs: number): readonly TimingSlot[] {
  if (!isTimelineEligible(timeline, atMs)) {
    return [];
  }
  return timeline.slots.filter((slot) => isSlotEligible(slot, atMs));
}

/**
 * The first instant in `(after, through]` at which any slot's eligibility can change.
 *
 * Between two such instants the eligible set is constant, which is exactly what makes skipping whole
 * passes of the pattern safe. Without this, a catch-up would happily skip past a slot that was
 * scheduled to appear during the outage.
 */
export function firstEligibilityBoundary(
  timeline: TimingTimeline,
  afterMs: number,
  throughMs: number,
): number | null {
  let best: number | null = null;
  const candidates: (number | null)[] = [timeline.eligibleFromMs, timeline.eligibleUntilMs];
  for (const slot of timeline.slots) {
    candidates.push(slot.eligibleFromMs, slot.eligibleUntilMs);
  }
  for (const value of candidates) {
    if (value === null || value <= afterMs || value > throughMs) {
      continue;
    }
    if (best === null || value < best) {
      best = value;
    }
  }
  return best;
}

/** A currently showing slot can be cut short by **its own** window, never by another slot's. */
function ownInvalidBoundary(
  slot: TimingSlot | undefined,
  startedAtMs: number,
  throughMs: number,
): number | null {
  if (!slot) {
    return null;
  }
  const value = slot.eligibleUntilMs;
  if (value === null || value <= startedAtMs || value > throughMs) {
    return null;
  }
  return value;
}

function nextEligibleAfter(
  timeline: TimingTimeline,
  currentSlotId: string | null,
  atMs: number,
): TimingSlot | null {
  const eligible = eligibleSlots(timeline, atMs);
  if (eligible.length === 0) {
    return null;
  }
  if (currentSlotId === null) {
    return eligible[0] as TimingSlot;
  }
  const current = timeline.slots.find((slot) => slot.id === currentSlotId);
  if (!current) {
    return eligible[0] as TimingSlot;
  }
  // The pattern repeats, so "after" wraps. Position — not eligibility order — is what an operator
  // arranged, so the successor is the next *position* that happens to be eligible.
  const after = eligible.find((slot) => slot.position > current.position);
  return after ?? (eligible[0] as TimingSlot);
}

/**
 * The next instant a display or a channel group must look again.
 *
 * The current slot's deadline, or the next eligibility boundary when nothing is running. `null`
 * means there is nothing scheduled to change — an empty timeline with no future windows. Content can
 * still turn up unscheduled, which the clock cannot know: server playback looks again for that itself.
 */
export function nextTimingBoundary(
  timeline: TimingTimeline,
  cursor: TimingCursor,
  atMs: number,
): number | null {
  const candidates: number[] = [];
  if (cursor.deadlineAtMs !== null && cursor.deadlineAtMs > atMs) {
    candidates.push(cursor.deadlineAtMs);
  }
  const boundaries: (number | null)[] = [timeline.eligibleFromMs, timeline.eligibleUntilMs];
  for (const slot of timeline.slots) {
    boundaries.push(slot.eligibleFromMs, slot.eligibleUntilMs);
  }
  for (const value of boundaries) {
    if (value !== null && value > atMs) {
      candidates.push(value);
    }
  }
  return candidates.length === 0 ? null : Math.min(...candidates);
}

/**
 * Walks a cursor forward to `atMs`.
 *
 * The heart of it is the boundary choice: when a slot's deadline has passed, the next slot starts at
 * **that deadline**, not at `atMs`. That single decision is what keeps a loop from stretching by the
 * accumulated lateness of every timer that ever fired.
 *
 * Long gaps are crossed with arithmetic. Within one stretch where the eligible set cannot change,
 * whole passes of the pattern are skipped by division rather than by stepping — so a week offline
 * costs one reconciliation and one provider call, not ten thousand of each.
 */
export function advanceCursor(
  timeline: TimingTimeline,
  cursor: TimingCursor,
  atMs: number,
): TimingAdvance {
  const current =
    cursor.slotId === null ? undefined : timeline.slots.find((s) => s.id === cursor.slotId);

  // Still running, and still allowed to be: nothing to decide.
  if (
    current &&
    cursor.deadlineAtMs !== null &&
    cursor.deadlineAtMs > atMs &&
    isSlotEligible(current, atMs) &&
    isTimelineEligible(timeline, atMs)
  ) {
    return { kind: "hold" };
  }

  // Where the next slot legitimately begins.
  let boundary = atMs;
  if (cursor.deadlineAtMs !== null && cursor.deadlineAtMs <= atMs) {
    boundary = cursor.deadlineAtMs;
  }
  const invalidAt = ownInvalidBoundary(current, cursor.startedAtMs ?? boundary, atMs);
  if (invalidAt !== null) {
    boundary = Math.min(boundary, invalidAt);
  }

  let slotId = cursor.slotId;
  let startedAtMs = boundary;
  let skipped = 0;

  for (let step = 0; step < TIMING_TRANSITION_LIMIT; step += 1) {
    const next = nextEligibleAfter(timeline, slotId, startedAtMs);
    if (!next) {
      // Nothing eligible at this instant. If something becomes eligible later in the gap, jump
      // straight to that instant rather than declaring the timeline empty for the whole outage.
      const boundaryAhead = firstEligibilityBoundary(timeline, startedAtMs, atMs);
      if (boundaryAhead === null) {
        return { kind: "empty" };
      }
      startedAtMs = boundaryAhead;
      slotId = null;
      continue;
    }

    const deadlineAtMs = startedAtMs + next.estimatedDurationMs;
    if (deadlineAtMs > atMs) {
      return { deadlineAtMs, kind: "advance", skipped, slotId: next.id, startedAtMs };
    }

    // The landed-on slot is already over. Skip whole passes of the pattern with a division, but only
    // as far as the millisecond before the next instant the eligible set could change.
    const changeAt = firstEligibilityBoundary(timeline, startedAtMs, atMs);
    const through = changeAt === null ? atMs : changeAt - 1;
    const stable = eligibleSlots(timeline, startedAtMs);
    const passDuration = stable.reduce((total, slot) => total + slot.estimatedDurationMs, 0);
    if (passDuration > 0 && deadlineAtMs <= through) {
      const passes = Math.floor((through - startedAtMs) / passDuration);
      if (passes > 0) {
        startedAtMs += passes * passDuration;
        skipped += passes * stable.length;
        continue;
      }
    }

    startedAtMs = deadlineAtMs;
    slotId = next.id;
    skipped += 1;
  }

  // Unreachable for any legitimate schedule. Holding is safer on a wall than spinning.
  return { kind: "hold" };
}

/** How much of a running slot is left. Never negative, and `null` when nothing is running. */
export function remainingMs(cursor: TimingCursor, atMs: number): number | null {
  if (cursor.deadlineAtMs === null) {
    return null;
  }
  return Math.max(0, cursor.deadlineAtMs - atMs);
}

/**
 * Where a resumed slot's window sits.
 *
 * The deadline is `now + remainder`, and the start is reconstructed **backwards** from it so the
 * whole-slot window stays consistent — a renderer computing progress from `start` and `deadline`
 * gets the same answer it would have got had the slot never been paused. A remainder captured under
 * a longer duration is clamped, so the reconstructed start can never land after the resume instant.
 */
export function resumeWindow(
  atMs: number,
  remainderMs: number,
  fullDurationMs: number,
): { readonly startedAtMs: number; readonly deadlineAtMs: number } {
  const remaining = Math.max(0, Math.min(remainderMs, fullDurationMs));
  const deadlineAtMs = atMs + remaining;
  return { deadlineAtMs, startedAtMs: deadlineAtMs - fullDurationMs };
}
