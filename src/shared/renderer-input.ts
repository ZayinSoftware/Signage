/**
 * The versioned input Signage hands a provider's browser renderer (ADR 0002, ADR 0006).
 *
 * This is the domain contract behind Signage's `signage.slide-renderer` capability. The platform
 * carries it as opaque JSON and validates only that it *is* JSON (ADR 0041); what it means is
 * entirely between Signage and the contributing module, and it is versioned by Signage's own
 * capability version so a renderer written against v1 keeps working when v2 exists.
 *
 * Import-free, because it is compiled into both the Node server that builds it and the browser
 * artifacts that consume it.
 *
 * ## What is deliberately absent
 *
 * No API client, no realtime subscription, no principal, no permissions, no configuration, no
 * database, no storage, and no credential. Mounting a renderer grants its module nothing: everything
 * it needs arrives here, because Signage is the party that was authorized to obtain it. That includes
 * its pictures, which Signage has already fetched and stored on this device (ADR 0018). A renderer
 * that needed to reach the network would need a later contract version, and this one does not weaken
 * to accommodate it.
 */

export const SIGNAGE_SLIDE_RENDERER_CONTRACT = "signage.slide-renderer";

/** Bumped when the shape below changes in a way a renderer can observe. 1.1.0 added `pictures`. */
export const SIGNAGE_SLIDE_RENDERER_INPUT_VERSION = "1.1.0";

/** Both clocks at the moment this input was built, so a renderer can compute the authoritative time
 * without trusting the local one.
 *
 * A television's clock is routinely wrong — sometimes by hours. `serverNowMs` is what the server
 * said the time was; `localNowMs` is what `Date.now()` said at the same instant on this device. A
 * renderer that wants the authoritative now computes `serverNowMs + (Date.now() - localNowMs)`,
 * which is correct regardless of how far off the device's clock is, and stays correct across a
 * pause because both anchors move together. */
export interface SignageRendererClock {
  readonly serverNowMs: number;
  readonly localNowMs: number;
}

/** The authoritative slot window. A renderer may do anything it likes inside it and may not extend
 * it: the deadline was set by Signage before the renderer mounted. */
export interface SignageRendererTiming {
  /** Absolute epoch milliseconds, on the server's clock. */
  readonly startedAtMs: number;
  readonly deadlineAtMs: number;
  readonly durationMs: number;
  readonly paused: boolean;
  /** How much of the slot is left when paused. `null` while running — the deadline is the answer. */
  readonly remainingMs: number | null;
}

/** One picture, ready to draw in an `<img>`. `url` is normally this device's own copy, which needs no
 * network. It is an address for this page only: use it, never keep it. */
export interface SignageRendererPicture {
  readonly url: string;
  readonly width: number;
  readonly height: number;
}

export interface SignageSlideRendererInput {
  readonly contract: typeof SIGNAGE_SLIDE_RENDERER_CONTRACT;
  readonly version: string;
  /** Which provider's content this is. Opaque; a renderer already knows its own. */
  readonly providerId: string;
  /** The provider's own identity for this content, and the revision of it being rendered. */
  readonly itemId: string;
  readonly itemRevision: string;
  /** The audience this channel renders. A renderer that has nothing audience-specific ignores it. */
  readonly audienceKey: string;
  /** The provider's own payload, exactly as it returned it. */
  readonly payload: unknown;
  /** Presentation values the provider supplied to its own renderer, or `null`. Signage never
   * interprets, merges, or overrides them, and never restyles a provider's output. */
  readonly presentation: unknown;
  /** The item's pictures this device has, by the key the provider gave each. One it could not fetch
   * is absent. Empty for an item without pictures. */
  readonly pictures: Readonly<Record<string, SignageRendererPicture>>;
  readonly timing: SignageRendererTiming;
  readonly clock: SignageRendererClock;
  /**
   * Changes whenever anything in this input changed.
   *
   * A renderer that keeps internal state keyed on it can tell "the same slide, updated" from "a
   * different slide" without comparing the whole input — which is exactly the distinction that lets
   * a cancelled event update a mounted React tree instead of restarting its slot.
   */
  readonly generation: string;
}

/** Builds the generation token. Deterministic, so two displays that received the same state compute
 * the same token and neither remounts when the other does not. */
export function signageRendererGeneration(input: {
  readonly selectionId: string;
  readonly revision: number;
  readonly audienceKey: string;
  readonly paused: boolean;
  /** The keys of the pictures at hand, so one that arrives late is a change too. */
  readonly pictures: readonly string[];
}): string {
  return [
    input.selectionId,
    input.revision,
    input.audienceKey,
    input.paused ? "p" : "r",
    ...[...input.pictures].sort(),
  ].join(":");
}

/** Whether two inputs describe the same logical slide, so a consumer can update in place rather than
 * remounting. Identity — not payload equality — is what decides. */
export function isSameSignageSlide(
  left: SignageSlideRendererInput,
  right: SignageSlideRendererInput,
): boolean {
  return (
    left.providerId === right.providerId &&
    left.itemId === right.itemId &&
    left.audienceKey === right.audienceKey
  );
}
