import { randomUUID } from "node:crypto";
import { SignageError } from "../errors.js";
import { type SignageStore, SignageStoreConflict, type StoredImageFolder } from "../store/types.js";

/**
 * Folders for images: organisation an operator keeps, and nothing else.
 *
 * A folder is a name and a membership. It moves no object in storage, changes no image's identity,
 * and is invisible to playback, so the worst a folder operation can do is file a picture somewhere
 * unhelpful. That is the whole reason deleting one is safe: its pictures go back to "not in a folder".
 */

export const SIGNAGE_FOLDER_LIMITS = Object.freeze({
  maxFolders: 100,
  maxNameLength: 80,
});

/** A folder's name as stored: trimmed, single-spaced, and a person's own words. */
export function normalizeFolderName(value: string): string {
  const name = value.replace(/\s+/gu, " ").trim();
  if (name.length === 0 || name.length > SIGNAGE_FOLDER_LIMITS.maxNameLength) {
    throw new SignageError("SIGNAGE_INVALID_REQUEST", { field: "name" });
  }
  for (const character of name) {
    const codePoint = character.codePointAt(0) ?? 0;
    if (codePoint < 0x20 || (codePoint >= 0x7f && codePoint <= 0x9f)) {
      throw new SignageError("SIGNAGE_INVALID_REQUEST", { field: "name" });
    }
  }
  return name;
}

function nameTaken(): SignageError {
  return new SignageError("SIGNAGE_CONFLICT", { reason: "folder-name-taken" });
}

export async function createImageFolder(input: {
  readonly store: SignageStore;
  readonly name: string;
  readonly newId?: () => string;
}): Promise<StoredImageFolder> {
  const name = normalizeFolderName(input.name);
  const existing = await input.store.listFolders();
  if (existing.length >= SIGNAGE_FOLDER_LIMITS.maxFolders) {
    throw new SignageError("SIGNAGE_CONFLICT", { maxFolders: SIGNAGE_FOLDER_LIMITS.maxFolders });
  }
  const id = (input.newId ?? randomUUID)();
  try {
    await input.store.insertFolder({ id, name });
  } catch (error) {
    if (error instanceof SignageStoreConflict) {
      throw nameTaken();
    }
    throw error;
  }
  const created = await input.store.findFolder(id);
  if (!created) {
    throw new SignageError("SIGNAGE_OPERATION_FAILED");
  }
  return created;
}

export async function renameImageFolder(input: {
  readonly store: SignageStore;
  readonly folderId: string;
  readonly name: string;
}): Promise<StoredImageFolder> {
  const name = normalizeFolderName(input.name);
  const existing = await input.store.findFolder(input.folderId);
  if (!existing) {
    throw new SignageError("SIGNAGE_NOT_FOUND");
  }
  if (existing.name === name) {
    return existing;
  }
  try {
    await input.store.renameFolder(input.folderId, name);
  } catch (error) {
    if (error instanceof SignageStoreConflict) {
      throw nameTaken();
    }
    throw error;
  }
  const renamed = await input.store.findFolder(input.folderId);
  if (!renamed) {
    throw new SignageError("SIGNAGE_OPERATION_FAILED");
  }
  return renamed;
}

export async function deleteImageFolder(input: {
  readonly store: SignageStore;
  readonly folderId: string;
}): Promise<void> {
  if (!(await input.store.findFolder(input.folderId))) {
    throw new SignageError("SIGNAGE_NOT_FOUND");
  }
  await input.store.deleteFolder(input.folderId);
}
