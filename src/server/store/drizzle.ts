import { randomUUID } from "node:crypto";
import { findEkklesiaDatabaseError, type ModuleDatabaseExecutor } from "@ekklesia/module-database";
import { type ModuleDrizzleDatabase, moduleDrizzle } from "@ekklesia/module-database/drizzle";
import { and, count, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import {
  imageAssets,
  imageFolders,
  imageRenditions,
  playbackStates,
  timelineSlots,
} from "../../schema/tables.js";
import { SIGNAGE_NATIVE_PROVIDER_ID } from "../../shared/native-images.js";
import { createPlaybackStore } from "./drizzle-playback.js";
import { createTimelineStore } from "./drizzle-timelines.js";
import { createViewerStore } from "./drizzle-viewers.js";
import {
  type NewStoredImage,
  type SignageImageStore,
  type SignageStore,
  SignageStoreConflict,
  type StoredImage,
  type StoredImageFolder,
  type StoredImageReferences,
  type StoredImageRendition,
} from "./types.js";

/**
 * The production implementation of Signage's data port, over the platform's Module Database ABI v1
 * executor (platform ADR 0050) through the module-side Drizzle adapter.
 *
 * This file is deliberately dull: it maps rows and nothing else. Every decision — what to write,
 * when a revision changes, what a no-op is — lives in the services above it, so that behaviour can
 * be proven without PostgreSQL and this mapping can be proven against a live one.
 *
 * The executor is the only way Signage reaches PostgreSQL. Drizzle compiles every query here, on
 * Signage's side; Core receives SQL text and bound values and nothing else. Nothing here constructs a
 * client, reads a connection string, or touches another module's table.
 */

const assetColumns = {
  contentSha256: imageAssets.contentSha256,
  createdAt: imageAssets.createdAt,
  displayName: imageAssets.displayName,
  encodedHeight: imageAssets.encodedHeight,
  encodedWidth: imageAssets.encodedWidth,
  expiresAt: imageAssets.expiresAt,
  folderId: imageAssets.folderId,
  hasAlpha: imageAssets.hasAlpha,
  height: imageAssets.height,
  id: imageAssets.id,
  orientation: imageAssets.orientation,
  originalByteSize: imageAssets.originalByteSize,
  originalContentType: imageAssets.originalContentType,
  originalFilename: imageAssets.originalFilename,
  originalObjectKey: imageAssets.originalObjectKey,
  status: imageAssets.status,
  width: imageAssets.width,
};

type AssetRow = {
  [Key in keyof typeof assetColumns]: (typeof imageAssets.$inferSelect)[Key];
};

const renditionColumns = {
  assetId: imageRenditions.assetId,
  byteSize: imageRenditions.byteSize,
  contentSha256: imageRenditions.contentSha256,
  contentType: imageRenditions.contentType,
  height: imageRenditions.height,
  kind: imageRenditions.kind,
  objectKey: imageRenditions.objectKey,
  width: imageRenditions.width,
};

/** PostgreSQL reports a uniqueness violation as SQLSTATE `23505`. Drizzle wraps whatever the
 * executor throws, so the stable Ekklesia database error is found through that wrapping; its SQLSTATE
 * is all that is read, and no driver error shape is ever relied on. */
function isUniqueViolation(error: unknown): boolean {
  return findEkklesiaDatabaseError(error)?.sqlState === "23505";
}

function toRendition(row: {
  byteSize: number;
  contentSha256: string;
  contentType: string;
  height: number;
  kind: string;
  objectKey: string;
  width: number;
}): StoredImageRendition {
  return {
    byteSize: row.byteSize,
    contentSha256: row.contentSha256,
    contentType: row.contentType,
    height: row.height,
    kind: row.kind === "thumbnail" ? "thumbnail" : "display",
    objectKey: row.objectKey,
    width: row.width,
  };
}

function toImage(row: AssetRow, renditions: readonly StoredImageRendition[]): StoredImage {
  return {
    contentSha256: row.contentSha256,
    createdAt: row.createdAt,
    displayName: row.displayName,
    encodedHeight: row.encodedHeight,
    encodedWidth: row.encodedWidth,
    expiresAt: row.expiresAt,
    folderId: row.folderId,
    hasAlpha: row.hasAlpha,
    height: row.height,
    id: row.id,
    orientation: row.orientation,
    originalByteSize: row.originalByteSize,
    originalContentType: row.originalContentType,
    originalFilename: row.originalFilename,
    originalObjectKey: row.originalObjectKey,
    renditions,
    status: row.status === "ready" ? "ready" : row.status === "failed" ? "failed" : "pending",
    width: row.width,
  };
}

export function createImageStore(database: ModuleDrizzleDatabase): SignageImageStore {
  async function renditionsFor(
    assetIds: readonly string[],
  ): Promise<Map<string, StoredImageRendition[]>> {
    const grouped = new Map<string, StoredImageRendition[]>();
    if (assetIds.length === 0) {
      return grouped;
    }
    const rows = await database
      .select(renditionColumns)
      .from(imageRenditions)
      .where(inArray(imageRenditions.assetId, [...assetIds]));
    for (const row of rows) {
      const list = grouped.get(row.assetId) ?? [];
      list.push(toRendition(row));
      grouped.set(row.assetId, list);
    }
    for (const list of grouped.values()) {
      list.sort((left, right) => left.kind.localeCompare(right.kind));
    }
    return grouped;
  }

  async function readFolders(): Promise<readonly StoredImageFolder[]> {
    const [folders, counts] = await Promise.all([
      database
        .select({
          createdAt: imageFolders.createdAt,
          id: imageFolders.id,
          name: imageFolders.name,
        })
        .from(imageFolders)
        .orderBy(sql`lower(${imageFolders.name})`),
      database
        .select({ folderId: imageAssets.folderId, images: count() })
        .from(imageAssets)
        .where(isNotNull(imageAssets.folderId))
        .groupBy(imageAssets.folderId),
    ]);
    const perFolder = new Map(counts.map((row) => [row.folderId, Number(row.images)]));
    return folders.map((folder) => ({ ...folder, imageCount: perFolder.get(folder.id) ?? 0 }));
  }

  async function hydrate(rows: readonly AssetRow[]): Promise<StoredImage[]> {
    const renditions = await renditionsFor(rows.map((row) => row.id));
    return rows.map((row) => toImage(row, renditions.get(row.id) ?? []));
  }

  return {
    async countImageReferences(imageId: string): Promise<StoredImageReferences> {
      const [slots, holds] = await Promise.all([
        database
          .select({ id: timelineSlots.id })
          .from(timelineSlots)
          .where(
            and(
              eq(timelineSlots.providerId, SIGNAGE_NATIVE_PROVIDER_ID),
              eq(timelineSlots.itemId, imageId),
            ),
          ),
        database
          .select({ groupId: playbackStates.groupId })
          .from(playbackStates)
          .where(eq(playbackStates.staticAssetId, imageId)),
      ]);
      return { slots: slots.length, staticHolds: holds.length };
    },

    async deleteImage(imageId: string): Promise<void> {
      // Renditions cascade with the asset, so one delete is the whole removal.
      await database.delete(imageAssets).where(eq(imageAssets.id, imageId));
    },

    async findImage(imageId: string): Promise<StoredImage | undefined> {
      const rows = (await database
        .select(assetColumns)
        .from(imageAssets)
        .where(eq(imageAssets.id, imageId))) as AssetRow[];
      return (await hydrate(rows))[0];
    },

    async findReadyImageByContentHash(contentSha256: string): Promise<StoredImage | undefined> {
      const rows = (await database
        .select(assetColumns)
        .from(imageAssets)
        .where(
          and(eq(imageAssets.contentSha256, contentSha256), eq(imageAssets.status, "ready")),
        )) as AssetRow[];
      return (await hydrate(rows))[0];
    },

    async insertImage(image: NewStoredImage): Promise<void> {
      try {
        await database.transaction(async (transaction) => {
          await transaction.insert(imageAssets).values({
            contentSha256: image.contentSha256,
            displayName: image.displayName,
            encodedHeight: image.encodedHeight,
            encodedWidth: image.encodedWidth,
            expiresAt: image.expiresAt,
            hasAlpha: image.hasAlpha,
            height: image.height,
            id: image.id,
            orientation: image.orientation,
            originalByteSize: image.originalByteSize,
            originalContentType: image.originalContentType,
            originalFilename: image.originalFilename,
            originalObjectKey: image.originalObjectKey,
            status: image.status,
            width: image.width,
          });
          await transaction.insert(imageRenditions).values(
            image.renditions.map((rendition) => ({
              assetId: image.id,
              byteSize: rendition.byteSize,
              contentSha256: rendition.contentSha256,
              contentType: rendition.contentType,
              height: rendition.height,
              id: randomUUID(),
              kind: rendition.kind,
              objectKey: rendition.objectKey,
              width: rendition.width,
            })),
          );
        });
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new SignageStoreConflict("image.contentSha256");
        }
        throw error;
      }
    },

    async listImages(): Promise<readonly StoredImage[]> {
      const rows = (await database
        .select(assetColumns)
        .from(imageAssets)
        .orderBy(desc(imageAssets.createdAt))) as AssetRow[];
      return hydrate(rows);
    },

    async updateImage(
      imageId: string,
      changes: {
        readonly displayName?: string;
        readonly expiresAt?: Date | null;
        readonly folderId?: string | null;
      },
    ): Promise<void> {
      const values: Record<string, unknown> = { updatedAt: new Date() };
      if (changes.folderId !== undefined) {
        values.folderId = changes.folderId;
      }
      if (changes.displayName !== undefined) {
        values.displayName = changes.displayName;
      }
      if (changes.expiresAt !== undefined) {
        values.expiresAt = changes.expiresAt;
      }
      await database.update(imageAssets).set(values).where(eq(imageAssets.id, imageId));
    },

    listFolders: readFolders,

    async findFolder(folderId: string): Promise<StoredImageFolder | undefined> {
      return (await readFolders()).find((folder) => folder.id === folderId);
    },

    async insertFolder(folder: { readonly id: string; readonly name: string }): Promise<void> {
      try {
        await database.insert(imageFolders).values({ id: folder.id, name: folder.name });
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new SignageStoreConflict("imageFolder.name");
        }
        throw error;
      }
    },

    async renameFolder(folderId: string, name: string): Promise<void> {
      try {
        await database
          .update(imageFolders)
          .set({ name, updatedAt: new Date() })
          .where(eq(imageFolders.id, folderId));
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new SignageStoreConflict("imageFolder.name");
        }
        throw error;
      }
    },

    async deleteFolder(folderId: string): Promise<void> {
      // The foreign key files its images back to "not in a folder"; nothing else is touched.
      await database.delete(imageFolders).where(eq(imageFolders.id, folderId));
    },
  };
}

/**
 * Signage's complete production store: the image half above, plus the timeline half beside it.
 *
 * Composed rather than written as one object because the two halves share nothing but the database
 * handle, and keeping them separate is what lets each be read on its own.
 *
 * Takes the ABI executor the platform hands a route handler or lifecycle hook, and binds Signage's
 * own Drizzle adapter to it here, once, so every caller reaches its tables the same way.
 */
export function createSignageStore(executor: ModuleDatabaseExecutor): SignageStore {
  const database = moduleDrizzle(executor);
  return {
    ...createImageStore(database),
    ...createTimelineStore(database),
    ...createPlaybackStore(database),
    ...createViewerStore(database),
  };
}
