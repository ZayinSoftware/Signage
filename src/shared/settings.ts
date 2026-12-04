/**
 * Signage's own operator settings, as one plain, JSON-safe shape.
 *
 * Deliberately **import-free**. This file is compiled into both halves of the module: the Node
 * server project and the browser project, whose TypeScript configuration declares `"types": []` so
 * that `process.env` fails to compile. Importing `@ekklesia/module-sdk` here would pull the backend
 * contracts barrel — and with it Drizzle's types and Node's globals — into every browser artifact,
 * which is exactly the boundary ADR 0024 closed. Reading these values from the platform's
 * configuration contract is therefore the server's job (`src/server/settings.ts`).
 *
 * Every value here is an **operator setting**: it survives restarts and is immutable for the life of
 * the process (ADR 0029). Domain state — which timeline is active, which slot is on screen, whether
 * playback is paused — lives in Signage's own tables instead, because those must change without one.
 */

/** How a native image that is not 16:9 is backed. External providers own their own rendering
 * completely and are never subject to these values. */
export const SIGNAGE_BACKGROUND_MODES = ["blurred", "solid", "black"] as const;

export type SignageBackgroundMode = (typeof SIGNAGE_BACKGROUND_MODES)[number];

export function isSignageBackgroundMode(value: unknown): value is SignageBackgroundMode {
  return (
    typeof value === "string" && (SIGNAGE_BACKGROUND_MODES as readonly string[]).includes(value)
  );
}

/** The presentation a native image falls back to when a slot overrides nothing. */
export interface SignageNativePresentationDefaults {
  readonly backgroundMode: SignageBackgroundMode;
  readonly backgroundColor: string;
  readonly backgroundDarkened: boolean;
  readonly blurPixels: number;
}

export interface SignageSettings {
  /** IANA zone every schedule in this installation is written and displayed in. Signage never
   * interprets an ambiguous local timestamp: stored instants are absolute, and this exists so a
   * *person* reading or writing one sees the zone the church actually keeps. */
  readonly timezone: string;
  readonly nativeImageDurationMs: number;
  readonly crossfadeMs: number;
  readonly nativePresentation: SignageNativePresentationDefaults;
  /** How long one content-provider call may take before Signage treats it as a temporary failure. */
  readonly providerTimeoutMs: number;
  /** How many resolved selections per channel group are retained as playback history. */
  readonly playbackHistoryLimit: number;
  /** Shortest interval between two persisted heartbeat writes for one steady viewer. */
  readonly viewerHeartbeatWriteMs: number;
}

export const SIGNAGE_HEX_COLOR = /^#[0-9a-f]{6}$/iu;

/** What Signage falls back to when a host supplies no configuration at all — the same values the
 * manifest declares as defaults, so the two can never disagree about what "unset" means. */
export const SIGNAGE_DEFAULT_SETTINGS: SignageSettings = Object.freeze({
  crossfadeMs: 1000,
  nativeImageDurationMs: 7000,
  nativePresentation: Object.freeze({
    backgroundColor: "#000000",
    backgroundDarkened: false,
    backgroundMode: "blurred",
    blurPixels: 20,
  }),
  playbackHistoryLimit: 50,
  providerTimeoutMs: 2000,
  timezone: "America/Chicago",
  viewerHeartbeatWriteMs: 30_000,
});
