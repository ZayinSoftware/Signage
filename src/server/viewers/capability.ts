import { SignageError } from "../errors.js";
import type { SignageStore } from "../store/types.js";
import { describeViewerHealth, updateViewerAssignment, type ViewerHealth } from "./service.js";

/**
 * `signage.displays` — sanitized viewer and channel health, and assignment, for another module.
 *
 * What a consuming module gets is exactly the roster an operator sees in the dashboard: names,
 * online state, assignment, what each screen last reported, and its most recent safe error code.
 *
 * What it deliberately does not get: a device credential, a pairing token, a session, a provider
 * payload, an object key, a delivery URL, or any private host internal. `deviceId` is the same
 * opaque correlation value Core exposes on a device principal — it identifies a screen, and it
 * unlocks nothing.
 */
export const SIGNAGE_DISPLAYS_CAPABILITY_VERSION = "1.0.0";

export interface SignageChannelSummary {
  readonly id: string;
  readonly groupId: string;
  readonly groupName: string;
  readonly key: string;
  readonly name: string;
  readonly isDefault: boolean;
}

export interface SignageDisplaysCapability {
  readonly contractVersion: string;
  listChannels(): Promise<readonly SignageChannelSummary[]>;
  listViewers(): Promise<readonly ViewerHealth[]>;
  /** Moves a screen to another channel. Refuses a channel that does not exist rather than leaving a
   * display pointed at nothing. */
  assignViewer(viewerId: string, channelId: string): Promise<ViewerHealth>;
  renameViewer(viewerId: string, name: string): Promise<ViewerHealth>;
}

export function createDisplaysCapability(
  store: () => SignageStore,
  now: () => Date,
): SignageDisplaysCapability {
  async function health(
    viewerId: string,
    name?: string,
    channelId?: string,
  ): Promise<ViewerHealth> {
    const viewer = await updateViewerAssignment({
      ...(channelId === undefined ? {} : { channelId }),
      ...(name === undefined ? {} : { name }),
      store: store(),
      viewerId,
    });
    return describeViewerHealth(viewer, now().getTime());
  }

  const capability: SignageDisplaysCapability = {
    assignViewer(viewerId: string, channelId: string): Promise<ViewerHealth> {
      if (typeof channelId !== "string" || channelId.length === 0) {
        return Promise.reject(new SignageError("SIGNAGE_INVALID_REQUEST", { field: "channelId" }));
      }
      return health(viewerId, undefined, channelId);
    },
    contractVersion: SIGNAGE_DISPLAYS_CAPABILITY_VERSION,
    async listChannels(): Promise<readonly SignageChannelSummary[]> {
      const groups = await store().listChannelGroups();
      return groups.flatMap((group) =>
        group.channels.map((channel) => ({
          groupId: group.group.id,
          groupName: group.group.name,
          id: channel.id,
          isDefault: channel.isDefault,
          key: channel.key,
          name: channel.name,
        })),
      );
    },
    async listViewers(): Promise<readonly ViewerHealth[]> {
      const atMs = now().getTime();
      const viewers = await store().listViewers();
      return viewers.map((viewer) => describeViewerHealth(viewer, atMs));
    },
    renameViewer(viewerId: string, name: string): Promise<ViewerHealth> {
      return health(viewerId, name, undefined);
    },
  };
  return Object.freeze(capability);
}
