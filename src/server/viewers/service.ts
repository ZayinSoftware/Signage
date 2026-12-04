import { randomUUID } from "node:crypto";
import { SignageError } from "../errors.js";
import type {
  SignageStore,
  StoredChannel,
  StoredViewer,
  StoredViewerError,
  ViewerChanges,
} from "../store/types.js";

/**
 * Viewer registration, assignment, heartbeat, and health (ADR 0004).
 *
 * Two rules shape everything here.
 *
 * **A viewer never chooses its channel.** A display registers with the identity it keeps in its own
 * IndexedDB and lands on the default channel of the default group. An administrator moves it from
 * the dashboard. A public display that could select its own channel would let anyone who reaches the
 * page decide what a screen shows.
 *
 * **A heartbeat is telemetry, never authority.** What a viewer reports about what it is showing is
 * recorded so an operator can see it; it never changes playback, and a local cursor is never
 * accepted as truth.
 */

/** The longest a viewer's own reported error detail may be. Bounded because it is operator-facing
 * text a display supplied, and because an unbounded one is a way to fill a table. */
export const SIGNAGE_VIEWER_ERROR_DETAIL_MAX = 200;
export const SIGNAGE_VIEWER_NAME_MAX = 120;
/** A display is considered offline when nothing has been heard from it for this long. Comfortably
 * more than a few missed heartbeats, so a slow network does not make a working screen look dead. */
export const SIGNAGE_VIEWER_OFFLINE_AFTER_MS = 90_000;

export interface ViewerSessionInput {
  readonly store: SignageStore;
  readonly viewerKey: string;
  /** The safe Core device identifier, when the principal is a paired device. Never a credential. */
  readonly deviceId: string | null;
  readonly at: Date;
  readonly newId?: () => string;
}

export interface ViewerSession {
  readonly viewer: StoredViewer;
  readonly channel: StoredChannel;
  readonly groupId: string;
}

const VIEWER_KEY = /^[\w-]{8,128}$/u;

export function isViewerKey(value: unknown): value is string {
  return typeof value === "string" && VIEWER_KEY.test(value);
}

/**
 * Registers a display, or recognizes one that has been here before.
 *
 * A returning viewer keeps its assignment, its name, and its history. Nothing about a reconnect
 * looks like a new screen, which is what keeps a display roster from filling with ghosts every time
 * a television reboots.
 */
export async function openViewerSession(input: ViewerSessionInput): Promise<ViewerSession> {
  if (!isViewerKey(input.viewerKey)) {
    throw new SignageError("SIGNAGE_INVALID_REQUEST", { field: "viewerKey" });
  }
  const newId = input.newId ?? randomUUID;
  const groups = await input.store.listChannelGroups();
  const group = groups[0];
  if (!group) {
    throw new SignageError("SIGNAGE_CONFLICT", { reason: "no-channel-group" });
  }

  const existing = await input.store.findViewerByKey(input.viewerKey);
  if (existing) {
    const changes: ViewerChanges = { lastSeenAt: input.at };
    if (input.deviceId !== null && input.deviceId !== existing.deviceId) {
      // A screen that was paired since it last checked in. The identifier is opaque and is stored
      // only so an operator can correlate the two rosters.
      Object.assign(changes, { deviceId: input.deviceId });
    }
    if (existing.channelId === null) {
      // Its channel was removed. It lands back on a default rather than rendering nothing.
      Object.assign(changes, { channelId: defaultChannelOf(group.channels).id });
    }
    await input.store.updateViewer(existing.id, changes);
    const refreshed = await input.store.findViewer(existing.id);
    if (!refreshed) {
      throw new SignageError("SIGNAGE_OPERATION_FAILED");
    }
    return resolveViewerSession(input.store, refreshed);
  }

  const channel = defaultChannelOf(group.channels);
  const viewer: StoredViewer = {
    cachedAssetCount: 0,
    channelId: channel.id,
    createdAt: input.at,
    deviceId: input.deviceId,
    id: newId(),
    lastError: null,
    lastSeenAt: input.at,
    name: "New display",
    offlineReady: false,
    reportedContributionId: null,
    reportedPlaybackRevision: null,
    reportedProviderId: null,
    reportedSelectionId: null,
    reportedTimelineId: null,
    viewerKey: input.viewerKey,
  };
  await input.store.insertViewer(viewer);
  await input.store.updateViewer(viewer.id, { lastSeenAt: input.at });
  return { channel, groupId: group.group.id, viewer };
}

function defaultChannelOf(channels: readonly StoredChannel[]): StoredChannel {
  const fallback = channels.find((channel) => channel.isDefault) ?? channels[0];
  if (!fallback) {
    throw new SignageError("SIGNAGE_CONFLICT", { reason: "no-channel" });
  }
  return fallback;
}

/**
 * Where a known viewer is assigned **now**: its own channel, or the default channel of the default
 * group when that channel no longer exists. A display asks this on every state fetch, which is what
 * makes an administrator's reassignment — or deleting the channel a screen was on — reach a display
 * that is already running, rather than only the next time it boots.
 */
export async function resolveViewerSession(
  store: SignageStore,
  viewer: StoredViewer,
): Promise<ViewerSession> {
  const groups = await store.listChannelGroups();
  for (const group of groups) {
    const channel = group.channels.find((candidate) => candidate.id === viewer.channelId);
    if (channel) {
      return { channel, groupId: group.group.id, viewer };
    }
  }
  const first = groups[0];
  if (!first) {
    throw new SignageError("SIGNAGE_CONFLICT", { reason: "no-channel-group" });
  }
  return { channel: defaultChannelOf(first.channels), groupId: first.group.id, viewer };
}

export interface ViewerHeartbeat {
  readonly reportedTimelineId?: string | null | undefined;
  readonly reportedSelectionId?: string | null | undefined;
  readonly reportedProviderId?: string | null | undefined;
  readonly reportedContributionId?: string | null | undefined;
  readonly reportedPlaybackRevision?: number | null | undefined;
  readonly offlineReady?: boolean | undefined;
  readonly cachedAssetCount?: number | undefined;
  readonly error?: { readonly code: string; readonly detail?: string | null } | null | undefined;
}

/**
 * Records a heartbeat, and **coalesces** it.
 *
 * A steady display checks in every few seconds. Writing a row every time would turn a wall of
 * televisions into a constant stream of PostgreSQL writes that says nothing new. So a write happens
 * only when something an operator would notice changed, or when enough time has passed that "last
 * seen" would otherwise go stale.
 *
 * Returns whether a write actually happened, so this is measurable rather than asserted.
 */
export async function recordViewerHeartbeat(input: {
  readonly store: SignageStore;
  readonly viewerId: string;
  readonly heartbeat: ViewerHeartbeat;
  readonly at: Date;
  readonly minimumWriteIntervalMs: number;
}): Promise<{ readonly written: boolean; readonly viewer: StoredViewer }> {
  const viewer = await input.store.findViewer(input.viewerId);
  if (!viewer) {
    throw new SignageError("SIGNAGE_NOT_FOUND");
  }

  const error = normalizeViewerError(input.heartbeat.error, input.at);
  const changed =
    fieldChanged(viewer.reportedTimelineId, input.heartbeat.reportedTimelineId) ||
    fieldChanged(viewer.reportedSelectionId, input.heartbeat.reportedSelectionId) ||
    fieldChanged(viewer.reportedProviderId, input.heartbeat.reportedProviderId) ||
    fieldChanged(viewer.reportedContributionId, input.heartbeat.reportedContributionId) ||
    fieldChanged(viewer.reportedPlaybackRevision, input.heartbeat.reportedPlaybackRevision) ||
    fieldChanged(viewer.offlineReady, input.heartbeat.offlineReady) ||
    fieldChanged(viewer.cachedAssetCount, input.heartbeat.cachedAssetCount) ||
    (viewer.lastError?.code ?? null) !== (error?.code ?? null);

  const staleMs = input.at.getTime() - (viewer.lastSeenAt?.getTime() ?? 0);
  if (!changed && staleMs < input.minimumWriteIntervalMs) {
    // Nothing new, and "last seen" is recent enough to still be true. Say nothing to the database.
    return { viewer, written: false };
  }

  const changes: ViewerChanges = { lastSeenAt: input.at };
  for (const key of [
    "cachedAssetCount",
    "offlineReady",
    "reportedContributionId",
    "reportedPlaybackRevision",
    "reportedProviderId",
    "reportedSelectionId",
    "reportedTimelineId",
  ] as const) {
    const value = input.heartbeat[key];
    if (value !== undefined) {
      Object.assign(changes, { [key]: value });
    }
  }
  if (input.heartbeat.error !== undefined) {
    Object.assign(changes, { lastError: error });
  }
  await input.store.updateViewer(input.viewerId, changes);
  const updated = await input.store.findViewer(input.viewerId);
  if (!updated) {
    throw new SignageError("SIGNAGE_OPERATION_FAILED");
  }
  return { viewer: updated, written: true };
}

function fieldChanged<Value>(current: Value, next: Value | undefined): boolean {
  return next !== undefined && next !== current;
}

/** A display's own reported error, bounded and stripped. A code and a short detail — never a stack,
 * a URL, a payload, or anything else a browser might have had to hand. */
function normalizeViewerError(error: ViewerHeartbeat["error"], at: Date): StoredViewerError | null {
  if (error === undefined || error === null) {
    return null;
  }
  if (typeof error.code !== "string" || error.code.length === 0 || error.code.length > 64) {
    throw new SignageError("SIGNAGE_INVALID_REQUEST", { field: "error.code" });
  }
  const detail = error.detail ?? null;
  if (
    detail !== null &&
    (typeof detail !== "string" || detail.length > SIGNAGE_VIEWER_ERROR_DETAIL_MAX)
  ) {
    throw new SignageError("SIGNAGE_INVALID_REQUEST", { field: "error.detail" });
  }
  return { at, code: error.code, detail };
}

export interface ViewerHealth {
  readonly id: string;
  readonly name: string;
  readonly online: boolean;
  readonly channelId: string | null;
  readonly deviceId: string | null;
  readonly lastSeenAtMs: number | null;
  readonly reportedTimelineId: string | null;
  readonly reportedSelectionId: string | null;
  readonly reportedProviderId: string | null;
  readonly reportedContributionId: string | null;
  readonly offlineReady: boolean;
  readonly cachedAssetCount: number;
  readonly lastError: {
    readonly code: string;
    readonly detail: string | null;
    readonly atMs: number;
  } | null;
}

/** What management sees. Everything is either Signage's own record or a value the display itself
 * reported through the bounded heartbeat contract — never a credential and never a host internal. */
export function describeViewerHealth(viewer: StoredViewer, atMs: number): ViewerHealth {
  const lastSeenAtMs = viewer.lastSeenAt?.getTime() ?? null;
  return {
    cachedAssetCount: viewer.cachedAssetCount,
    channelId: viewer.channelId,
    deviceId: viewer.deviceId,
    id: viewer.id,
    lastError:
      viewer.lastError === null
        ? null
        : {
            atMs: viewer.lastError.at.getTime(),
            code: viewer.lastError.code,
            detail: viewer.lastError.detail,
          },
    lastSeenAtMs,
    name: viewer.name,
    offlineReady: viewer.offlineReady,
    online: lastSeenAtMs !== null && atMs - lastSeenAtMs < SIGNAGE_VIEWER_OFFLINE_AFTER_MS,
    reportedContributionId: viewer.reportedContributionId,
    reportedProviderId: viewer.reportedProviderId,
    reportedSelectionId: viewer.reportedSelectionId,
    reportedTimelineId: viewer.reportedTimelineId,
  };
}

/** Assigns a viewer to a channel, or renames it. Refuses a channel that does not exist rather than
 * silently leaving a screen unassigned. */
export async function updateViewerAssignment(input: {
  readonly store: SignageStore;
  readonly viewerId: string;
  readonly name?: string | undefined;
  readonly channelId?: string | undefined;
}): Promise<StoredViewer> {
  const viewer = await input.store.findViewer(input.viewerId);
  if (!viewer) {
    throw new SignageError("SIGNAGE_NOT_FOUND");
  }
  const changes: ViewerChanges = {};
  if (input.name !== undefined && input.name !== viewer.name) {
    if (input.name.length === 0 || input.name.length > SIGNAGE_VIEWER_NAME_MAX) {
      throw new SignageError("SIGNAGE_INVALID_REQUEST", { field: "name" });
    }
    Object.assign(changes, { name: input.name });
  }
  if (input.channelId !== undefined && input.channelId !== viewer.channelId) {
    const groups = await input.store.listChannelGroups();
    const exists = groups.some((group) =>
      group.channels.some((channel) => channel.id === input.channelId),
    );
    if (!exists) {
      throw new SignageError("SIGNAGE_NOT_FOUND");
    }
    Object.assign(changes, { channelId: input.channelId });
  }
  if (Object.keys(changes).length === 0) {
    return viewer;
  }
  await input.store.updateViewer(input.viewerId, changes);
  const updated = await input.store.findViewer(input.viewerId);
  if (!updated) {
    throw new SignageError("SIGNAGE_OPERATION_FAILED");
  }
  return updated;
}
