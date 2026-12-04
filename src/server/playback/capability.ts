import type { PlaybackSnapshot, SignagePlaybackService } from "./service.js";

/**
 * `signage.playback` — sanitized playback state and commands for another module.
 *
 * The intended consumer is something like an Ekklesia Companion: a module that gives a volunteer at
 * the back of a room a way to hold a slide or black out a screen. What it gets is exactly the
 * operations an operator has in the dashboard, over the same authoritative service, with the same
 * serialization.
 *
 * What it deliberately is **not**: a transport. There is no topic, no broker, no webhook, no
 * integration vocabulary of any kind in this contract — a consumer that wanted to bridge these
 * commands onto something else would do that in its own module, where that decision belongs.
 *
 * What it deliberately does not carry: a Core credential, a session, a device identity, a provider
 * payload, or any private host internal. State here is identity, timing, and revisions.
 */
export const SIGNAGE_PLAYBACK_CAPABILITY_VERSION = "1.0.0";

/** One channel group's state, exactly as a display sees it. */
export type SignagePlaybackState = PlaybackSnapshot;

export interface SignagePlaybackCapability {
  readonly contractVersion: string;
  /** Every channel group and its current authoritative state. */
  listGroups(): Promise<readonly SignagePlaybackState[]>;
  readGroup(groupId: string): Promise<SignagePlaybackState>;
  /** Immediately, or queued for the next safe slot boundary. */
  activate(
    groupId: string,
    timelineId: string,
    when: "now" | "next-boundary",
  ): Promise<SignagePlaybackState>;
  pause(groupId: string): Promise<SignagePlaybackState>;
  resume(groupId: string): Promise<SignagePlaybackState>;
  next(groupId: string): Promise<SignagePlaybackState>;
  previous(groupId: string): Promise<SignagePlaybackState>;
  setBlackout(groupId: string, on: boolean): Promise<SignagePlaybackState>;
  /** `null` clears the hold and continues the slide underneath from its preserved remainder. */
  setStaticHold(groupId: string, imageId: string | null): Promise<SignagePlaybackState>;
  /** Re-resolves provider availability and the current selection without disturbing the frame. */
  reload(groupId: string): Promise<SignagePlaybackState>;
}

export function createPlaybackCapability(
  playback: () => SignagePlaybackService,
  listGroupIds: () => Promise<readonly string[]>,
): SignagePlaybackCapability {
  const capability: SignagePlaybackCapability = {
    activate: (groupId: string, timelineId: string, when: "now" | "next-boundary") =>
      playback().activate(groupId, timelineId, when),
    contractVersion: SIGNAGE_PLAYBACK_CAPABILITY_VERSION,
    async listGroups(): Promise<readonly SignagePlaybackState[]> {
      const ids = await listGroupIds();
      return Promise.all(ids.map((groupId) => playback().snapshot(groupId)));
    },
    next: (groupId: string) => playback().next(groupId),
    pause: (groupId: string) => playback().pause(groupId),
    previous: (groupId: string) => playback().previous(groupId),
    readGroup: (groupId: string) => playback().snapshot(groupId),
    reload: (groupId: string) => playback().reload(groupId),
    resume: (groupId: string) => playback().resume(groupId),
    setBlackout: (groupId: string, on: boolean) => playback().setBlackout(groupId, on),
    setStaticHold: (groupId: string, imageId: string | null) =>
      playback().setStaticHold(groupId, imageId),
  };
  return Object.freeze(capability);
}
