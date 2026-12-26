/**
 * Signage's narrow data port.
 *
 * Every piece of Signage's behaviour — ingest, timeline editing, provider resolution, authoritative
 * playback, viewer health — is written against this interface rather than against Drizzle directly.
 * There are two implementations: the production one over the platform's database ABI executor
 * (`./drizzle.ts`), and an in-memory one used by tests.
 *
 * This is the same discipline Core's own migration runner follows, and it exists for the same
 * reason: the behaviour worth proving is *what Signage decides*, and proving that against a real
 * PostgreSQL for every case would make the interesting tests slow, flaky, and rare. The Drizzle
 * implementation is exercised separately, against a live disposable database, where what is being
 * proven is the mapping rather than the decision.
 *
 * The port is deliberately **narrow and domain-shaped**. It exposes the operations Signage performs,
 * not a query language: there is no way to express an arbitrary join, and no way for a caller to
 * reach a table this file does not name.
 */

export interface StoredImageRendition {
  readonly kind: "display" | "thumbnail";
  readonly objectKey: string;
  readonly contentType: string;
  readonly contentSha256: string;
  readonly byteSize: number;
  readonly width: number;
  readonly height: number;
}

export interface StoredImage {
  readonly id: string;
  readonly contentSha256: string;
  readonly displayName: string;
  readonly originalFilename: string;
  readonly originalObjectKey: string;
  readonly originalContentType: string;
  readonly originalByteSize: number;
  /** How the original should appear once its own orientation is applied. */
  readonly width: number;
  readonly height: number;
  readonly encodedWidth: number;
  readonly encodedHeight: number;
  readonly orientation: number | null;
  readonly hasAlpha: boolean;
  readonly status: "pending" | "ready" | "failed";
  /** Null is permanent. */
  readonly expiresAt: Date | null;
  /** The folder it is filed in, or null for "not in a folder". Organisation only. */
  readonly folderId: string | null;
  readonly createdAt: Date;
  readonly renditions: readonly StoredImageRendition[];
}

/** A folder images are filed in, and how many are in it now. */
export interface StoredImageFolder {
  readonly id: string;
  readonly name: string;
  readonly imageCount: number;
  readonly createdAt: Date;
}

export interface NewStoredImage extends Omit<StoredImage, "createdAt" | "status" | "folderId"> {
  readonly status: "ready";
}

export interface StoredImageReferences {
  /** Timeline slots pinned to this image. */
  readonly slots: number;
  /** Channel groups currently holding this image as a static hold. */
  readonly staticHolds: number;
}

export interface SignageImageStore {
  listImages(): Promise<readonly StoredImage[]>;
  findImage(imageId: string): Promise<StoredImage | undefined>;
  /** Content-addressed lookup, restricted to `ready` assets: an asset whose ingest failed must not
   * make a retry of the same bytes a no-op. */
  findReadyImageByContentHash(contentSha256: string): Promise<StoredImage | undefined>;
  /**
   * Inserts the asset and every rendition **atomically**. A partially inserted asset would be
   * selectable by playback with renditions that do not exist.
   *
   * Rejects with {@link SignageStoreConflict} when an asset with the same content hash already
   * exists, so a race between two identical uploads resolves to one asset rather than to a
   * corrupted pair.
   */
  insertImage(image: NewStoredImage): Promise<void>;
  /** Applies only the fields present. An exact no-op is the caller's to detect, not the store's. */
  updateImage(
    imageId: string,
    changes: {
      readonly displayName?: string;
      readonly expiresAt?: Date | null;
      readonly folderId?: string | null;
    },
  ): Promise<void>;
  deleteImage(imageId: string): Promise<void>;
  countImageReferences(imageId: string): Promise<StoredImageReferences>;
  listFolders(): Promise<readonly StoredImageFolder[]>;
  findFolder(folderId: string): Promise<StoredImageFolder | undefined>;
  /** Rejects with {@link SignageStoreConflict} (`imageFolder.name`) when a folder already has that
   * name, ignoring case. */
  insertFolder(folder: { readonly id: string; readonly name: string }): Promise<void>;
  /** Same conflict as {@link insertFolder}. */
  renameFolder(folderId: string, name: string): Promise<void>;
  /** Files every image in it back to "not in a folder", then removes it. Never deletes an image. */
  deleteFolder(folderId: string): Promise<void>;
}

/** Thrown by a store implementation when a uniqueness guarantee the database owns was violated.
 * Carries no driver message, no SQL, and no constraint name — only which guarantee it was. */
export class SignageStoreConflict extends Error {
  readonly guarantee: string;

  constructor(guarantee: string) {
    super("A Signage uniqueness guarantee was violated.");
    this.name = "SignageStoreConflict";
    this.guarantee = guarantee;
    this.stack = `${this.name}: ${this.message}`;
  }
}

// -------------------------------------------------------------------------------------------------
// Timelines, provider sources, and slots.
// -------------------------------------------------------------------------------------------------

export interface StoredTimeline {
  readonly id: string;
  readonly name: string;
  readonly description: string | null;
  /** Half-open `[eligibleFrom, eligibleUntil)`. */
  readonly eligibleFrom: Date | null;
  readonly eligibleUntil: Date | null;
  /** Increments only on a semantic change, so a client can compare and refetch. */
  readonly revision: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface StoredProviderSource {
  readonly id: string;
  readonly timelineId: string;
  /** Another module's opaque identity. Never a foreign key. */
  readonly providerId: string;
  readonly sourceId: string;
  readonly label: string;
  /** Stable and opaque. Every slot referencing this row passes it to `resolveNext`, which is what
   * makes repeated slots one rotation rather than several (ADR 0003). */
  readonly selectionScope: string;
  readonly createdAt: Date;
}

export type StoredSlotKind = "provider-source" | "pinned-item";

/** Native-image presentation overrides. Every field is `null` for "take the installation default",
 * and the whole group is meaningless for a slot whose content comes from another module — an
 * external provider owns its rendering completely. */
export interface StoredSlotPresentation {
  readonly backgroundMode: "blurred" | "solid" | "black" | null;
  readonly backgroundColor: string | null;
  readonly backgroundDarkened: boolean | null;
  readonly blurPixels: number | null;
  readonly foregroundShadow: boolean | null;
}

export interface StoredSlot {
  readonly id: string;
  readonly timelineId: string;
  /** Unique within the timeline and contiguous from zero. */
  readonly position: number;
  readonly kind: StoredSlotKind;
  /** Set for a `provider-source` slot. */
  readonly sourceId: string | null;
  /** Set for a `pinned-item` slot. Both opaque. */
  readonly providerId: string | null;
  readonly itemId: string | null;
  readonly enabled: boolean;
  readonly durationOverrideMs: number | null;
  readonly eligibleFrom: Date | null;
  readonly eligibleUntil: Date | null;
  readonly presentation: StoredSlotPresentation;
}

/** A timeline and everything in it, in one read. Slots are ordered by position. */
export interface StoredTimelineDetail {
  readonly timeline: StoredTimeline;
  readonly sources: readonly StoredProviderSource[];
  readonly slots: readonly StoredSlot[];
}

export type NewStoredTimeline = Omit<StoredTimeline, "createdAt" | "revision" | "updatedAt">;
export type NewStoredProviderSource = Omit<StoredProviderSource, "createdAt">;
/** Position is assigned by the store, which is what keeps positions contiguous without every caller
 * having to know the current length. */
export type NewStoredSlot = Omit<StoredSlot, "position">;

export interface TimelineChanges {
  readonly name?: string;
  readonly description?: string | null;
  readonly eligibleFrom?: Date | null;
  readonly eligibleUntil?: Date | null;
}

export interface SlotChanges {
  readonly enabled?: boolean;
  readonly durationOverrideMs?: number | null;
  readonly eligibleFrom?: Date | null;
  readonly eligibleUntil?: Date | null;
  readonly presentation?: Partial<StoredSlotPresentation>;
  readonly itemId?: string;
}

/** Where a timeline is currently referenced by live playback. Reported so a delete can refuse with
 * something an operator can act on rather than cascading silently. */
export interface StoredTimelineUsage {
  readonly activeGroups: number;
  readonly pendingGroups: number;
  readonly scheduledGroups: number;
}

export interface SignageTimelineStore {
  listTimelines(): Promise<readonly StoredTimeline[]>;
  findTimeline(timelineId: string): Promise<StoredTimelineDetail | undefined>;
  /**
   * Creates a timeline together with every source and slot it starts with, **atomically**.
   *
   * One operation rather than three, because that is what makes duplication safe: a copy that
   * committed its timeline and then failed on its slots would be a half-copy an operator has to
   * find and clean up. Slot positions are assigned from the order given.
   */
  createTimeline(input: {
    readonly timeline: NewStoredTimeline;
    readonly sources: readonly NewStoredProviderSource[];
    readonly slots: readonly NewStoredSlot[];
  }): Promise<void>;
  /** Applies only the fields present, and bumps the revision. An exact no-op is the caller's to
   * detect: the store does not guess what "changed" means. */
  updateTimeline(timelineId: string, changes: TimelineChanges): Promise<void>;
  deleteTimeline(timelineId: string): Promise<void>;
  timelineUsage(timelineId: string): Promise<StoredTimelineUsage>;

  addSource(source: NewStoredProviderSource): Promise<void>;
  /** Removes the source and every slot that referenced it, then renumbers what remains. */
  removeSource(sourceId: string): Promise<void>;

  /** Appends a slot at the end, or inserts it at `position` and shifts the rest. */
  addSlot(slot: NewStoredSlot, position?: number): Promise<void>;
  updateSlot(slotId: string, changes: SlotChanges): Promise<void>;
  /** Removes the slot and renumbers the remainder so positions stay contiguous. */
  removeSlot(slotId: string): Promise<void>;
  /**
   * Rewrites the whole order.
   *
   * All-or-nothing and exhaustive: the given ids must be exactly the timeline's current slots, so a
   * reorder can never lose a slot, duplicate one, or leave a gap. Rejects with
   * {@link SignageStoreConflict} otherwise.
   */
  reorderSlots(timelineId: string, orderedSlotIds: readonly string[]): Promise<void>;
}

/** The complete port. It grows one section at a time as Signage's behaviour does. */

// -------------------------------------------------------------------------------------------------
// Channel groups, channels, playback, and resolved selections.
// -------------------------------------------------------------------------------------------------

export interface StoredChannel {
  readonly id: string;
  readonly groupId: string;
  /** The audience key handed to a provider. The base channel's is `default`. */
  readonly key: string;
  readonly name: string;
  readonly isDefault: boolean;
}

export interface StoredChannelGroup {
  readonly id: string;
  readonly name: string;
  readonly revision: number;
}

export type StoredTransport = "idle" | "playing" | "paused" | "static";

/** One channel group's authoritative clock. Every instant is absolute (ADR 0005). */
export interface StoredPlaybackState {
  readonly groupId: string;
  readonly activeTimelineId: string | null;
  readonly pendingTimelineId: string | null;
  readonly pendingRequestedAt: Date | null;
  readonly scheduledTimelineId: string | null;
  readonly scheduledActivationAt: Date | null;
  readonly currentSelectionId: string | null;
  readonly currentSlotId: string | null;
  readonly slotStartedAt: Date | null;
  readonly slotDeadlineAt: Date | null;
  readonly pausedRemainingMs: number | null;
  readonly paused: boolean;
  readonly blackout: boolean;
  readonly staticAssetId: string | null;
  readonly revision: number;
  readonly nextSequence: number;
  readonly updatedAt: Date;
}

export interface StoredChannelGroupDetail {
  readonly group: StoredChannelGroup;
  readonly channels: readonly StoredChannel[];
  readonly playback: StoredPlaybackState;
}

export type PlaybackChanges = Partial<
  Omit<StoredPlaybackState, "groupId" | "revision" | "updatedAt">
>;

export interface StoredSelectionVariant {
  readonly audienceKey: string;
  readonly isDefault: boolean;
  readonly payload: unknown;
}

/** One picture a selection is drawn with, as its provider named it (ADR 0018). */
export interface StoredSelectionPicture {
  readonly key: string;
  readonly revision: string;
  readonly width: number;
  readonly height: number;
}

/** One logical selection, resolved once for a whole channel group. */
export interface StoredSelection {
  readonly id: string;
  readonly groupId: string;
  readonly sequence: number;
  readonly timelineId: string | null;
  readonly slotId: string | null;
  readonly selectionScope: string | null;
  readonly providerId: string;
  readonly itemId: string;
  readonly itemRevision: string;
  readonly itemLabel: string | null;
  readonly rendererContributionId: string | null;
  readonly rendererContributionVersion: string | null;
  readonly presentation: unknown;
  readonly pictures: readonly StoredSelectionPicture[];
  readonly durationMs: number;
  readonly resolvedAt: Date;
  readonly startedAt: Date | null;
  readonly deadlineAt: Date | null;
  readonly availableUntil: Date | null;
  readonly withdrawn: boolean;
  readonly stale: boolean;
  /** Increments when a refresh changes payloads without changing which item this is — the change
   * that updates a mounted renderer in place rather than restarting its slot. */
  readonly revision: number;
  readonly variants: readonly StoredSelectionVariant[];
}

export type NewStoredSelection = Omit<StoredSelection, "resolvedAt" | "revision">;

export interface SelectionChanges {
  readonly startedAt?: Date | null;
  readonly deadlineAt?: Date | null;
  readonly availableUntil?: Date | null;
  readonly withdrawn?: boolean;
  readonly stale?: boolean;
  readonly durationMs?: number;
  readonly itemRevision?: string;
  readonly itemLabel?: string | null;
  readonly presentation?: unknown;
  readonly pictures?: readonly StoredSelectionPicture[];
  /** Replaces the whole variant set. A partial update would leave an audience rendering a payload
   * from a revision that no longer exists. */
  readonly variants?: readonly StoredSelectionVariant[];
  /** Increments the selection's revision, which is what tells a mounted renderer to update. */
  readonly bumpRevision?: boolean;
}

export interface SignagePlaybackStore {
  listChannelGroups(): Promise<readonly StoredChannelGroupDetail[]>;
  findChannelGroup(groupId: string): Promise<StoredChannelGroupDetail | undefined>;
  /** Creates a group, its playback row, and its one default channel, atomically. A group without a
   * default channel would have nowhere for a viewer to land. */
  createChannelGroup(input: {
    readonly groupId: string;
    readonly name: string;
    readonly channelId: string;
    readonly channelName: string;
  }): Promise<void>;
  /** Deletes a group and moves every assigned viewer to the supplied fallback channel atomically,
   * so removing a group can never leave a display unassigned. */
  deleteChannelGroup(groupId: string, fallbackChannelId: string): Promise<void>;
  addChannel(channel: StoredChannel): Promise<void>;
  /** Refuses to remove a group's default channel: something must remain for a viewer to join. */
  removeChannel(channelId: string): Promise<void>;
  /** Applies only the fields present, and bumps the group's playback revision. */
  updatePlayback(
    groupId: string,
    changes: PlaybackChanges,
    options?: { readonly bumpRevision?: boolean },
  ): Promise<void>;
  /** Takes the next sequence number for this group and increments it, atomically. */
  takeSelectionSequence(groupId: string): Promise<number>;

  insertSelection(selection: NewStoredSelection): Promise<void>;
  findSelection(selectionId: string): Promise<StoredSelection | undefined>;
  updateSelection(selectionId: string, changes: SelectionChanges): Promise<void>;
  /** Most recent first, bounded. This is the history `previous` walks. */
  listSelections(groupId: string, limit: number): Promise<readonly StoredSelection[]>;
  /** The most recent selection for one selection scope, so a provider's rotation can be re-seeded
   * from what actually played rather than from the beginning. */
  findLatestSelectionForScope(
    groupId: string,
    selectionScope: string,
  ): Promise<StoredSelection | undefined>;
  /** Keeps the newest `limit` selections for a group and removes the rest. */
  pruneSelections(groupId: string, limit: number): Promise<void>;
}

/** The complete port. It grows one section at a time as Signage's behaviour does. */

// -------------------------------------------------------------------------------------------------
// Viewers.
// -------------------------------------------------------------------------------------------------

/** A sanitized report from a display. Never an exception, a stack, a URL, or a payload. */
export interface StoredViewerError {
  readonly code: string;
  readonly detail: string | null;
  readonly at: Date;
}

export interface StoredViewer {
  readonly id: string;
  /** The persistent identity a display keeps in its own IndexedDB, so a reconnect is recognized as
   * the same screen rather than a new one. */
  readonly viewerKey: string;
  readonly name: string;
  /** The **safe** Core device identifier a paired display's principal carries — an opaque
   * correlation value. Signage never sees, stores, or handles a device credential. */
  readonly deviceId: string | null;
  readonly channelId: string | null;
  readonly lastSeenAt: Date | null;
  readonly reportedTimelineId: string | null;
  readonly reportedSelectionId: string | null;
  readonly reportedProviderId: string | null;
  readonly reportedContributionId: string | null;
  readonly reportedPlaybackRevision: number | null;
  readonly offlineReady: boolean;
  readonly cachedAssetCount: number;
  readonly lastError: StoredViewerError | null;
  readonly createdAt: Date;
}

export type NewStoredViewer = Omit<StoredViewer, "createdAt" | "lastSeenAt" | "lastError">;

export interface ViewerChanges {
  readonly name?: string;
  readonly channelId?: string | null;
  readonly deviceId?: string | null;
  readonly lastSeenAt?: Date;
  readonly reportedTimelineId?: string | null;
  readonly reportedSelectionId?: string | null;
  readonly reportedProviderId?: string | null;
  readonly reportedContributionId?: string | null;
  readonly reportedPlaybackRevision?: number | null;
  readonly offlineReady?: boolean;
  readonly cachedAssetCount?: number;
  readonly lastError?: StoredViewerError | null;
}

export interface SignageViewerStore {
  listViewers(): Promise<readonly StoredViewer[]>;
  findViewer(viewerId: string): Promise<StoredViewer | undefined>;
  findViewerByKey(viewerKey: string): Promise<StoredViewer | undefined>;
  insertViewer(viewer: NewStoredViewer): Promise<void>;
  updateViewer(viewerId: string, changes: ViewerChanges): Promise<void>;
  deleteViewer(viewerId: string): Promise<void>;
}

/** The complete port. It grows one section at a time as Signage's behaviour does. */
export type SignageStore = SignageImageStore &
  SignagePlaybackStore &
  SignageTimelineStore &
  SignageViewerStore;
