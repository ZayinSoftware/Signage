import { ModuleDatabaseError } from "@ekklesia/module-database";
import { beforeEach, describe, expect, it } from "vitest";
import {
  createImageFolder,
  deleteImageFolder,
  normalizeFolderName,
  renameImageFolder,
  SIGNAGE_FOLDER_LIMITS,
} from "../src/server/images/folders.js";
import { updateNativeImage } from "../src/server/images/service.js";
import { createSignageStore } from "../src/server/store/drizzle.js";
import { type SignageStore, SignageStoreConflict } from "../src/server/store/types.js";
import { createFakeAbiExecutor } from "./support/abi-executor.js";
import { createMemorySignageStore, type MemorySignageStore } from "./support/memory-store.js";

/**
 * Image folders: organisation only. What these prove is that a folder can be made, named, renamed,
 * filled and removed without any picture being lost or any stored object being touched.
 */

let store: MemorySignageStore;
let counter = 0;
const newId = () => `00000000-0000-4000-8000-${String(++counter).padStart(12, "0")}`;

async function seedImage(name = "Welcome.png"): Promise<string> {
  const id = newId();
  await store.insertImage({
    contentSha256: id.replace(/-/gu, "").padEnd(64, "a"),
    displayName: name,
    encodedHeight: 1080,
    encodedWidth: 1920,
    expiresAt: null,
    hasAlpha: false,
    height: 1080,
    id,
    orientation: null,
    originalByteSize: 1000,
    originalContentType: "image/png",
    originalFilename: name,
    originalObjectKey: `native-images/assets/${id}/original.png`,
    renditions: [],
    status: "ready",
    width: 1920,
  });
  return id;
}

beforeEach(() => {
  store = createMemorySignageStore();
  counter = 0;
});

describe("a folder's name", () => {
  it("is trimmed and single-spaced, and must say something", () => {
    expect(normalizeFolderName("  Easter   2026 ")).toBe("Easter 2026");
    expect(() => normalizeFolderName("   ")).toThrow();
    expect(() =>
      normalizeFolderName("a".repeat(SIGNAGE_FOLDER_LIMITS.maxNameLength + 1)),
    ).toThrow();
    expect(() => normalizeFolderName("bad\u0007name")).toThrow();
  });
});

describe("creating, renaming and listing folders", () => {
  it("creates a folder, empty, and lists folders by name regardless of case", async () => {
    await createImageFolder({ name: "sermons", newId, store });
    await createImageFolder({ name: "Announcements", newId, store });

    expect((await store.listFolders()).map((folder) => [folder.name, folder.imageCount])).toEqual([
      ["Announcements", 0],
      ["sermons", 0],
    ]);
  });

  it("refuses a second folder whose name differs only in case, in words an operator can act on", async () => {
    await createImageFolder({ name: "Sermons", newId, store });

    await expect(createImageFolder({ name: "sermons", newId, store })).rejects.toMatchObject({
      code: "SIGNAGE_CONFLICT",
      detail: { reason: "folder-name-taken" },
    });
    expect(await store.listFolders()).toHaveLength(1);
  });

  it("stops at a sensible number of folders", async () => {
    for (let index = 0; index < SIGNAGE_FOLDER_LIMITS.maxFolders; index += 1) {
      await createImageFolder({ name: `Folder ${index}`, newId, store });
    }
    await expect(createImageFolder({ name: "One more", newId, store })).rejects.toMatchObject({
      code: "SIGNAGE_CONFLICT",
      detail: { maxFolders: SIGNAGE_FOLDER_LIMITS.maxFolders },
    });
  });

  it("renames a folder, keeps what is in it, and treats the same name as nothing to do", async () => {
    const folder = await createImageFolder({ name: "Old", newId, store });
    const image = await seedImage();
    await updateNativeImage({ assetId: image, folderId: folder.id, store });

    const renamed = await renameImageFolder({ folderId: folder.id, name: "New", store });
    expect(renamed).toMatchObject({ imageCount: 1, name: "New" });
    expect(await renameImageFolder({ folderId: folder.id, name: "New", store })).toMatchObject({
      name: "New",
    });
  });

  it("will not rename a folder onto another's name, or rename one that is not there", async () => {
    const first = await createImageFolder({ name: "One", newId, store });
    await createImageFolder({ name: "Two", newId, store });

    await expect(
      renameImageFolder({ folderId: first.id, name: "two", store }),
    ).rejects.toMatchObject({ detail: { reason: "folder-name-taken" } });
    await expect(
      renameImageFolder({ folderId: newId(), name: "Anything", store }),
    ).rejects.toMatchObject({ code: "SIGNAGE_NOT_FOUND" });
  });
});

describe("filing images", () => {
  it("files a picture in a folder and out again, and counts what is in it", async () => {
    const folder = await createImageFolder({ name: "Youth", newId, store });
    const image = await seedImage();

    const filed = await updateNativeImage({ assetId: image, folderId: folder.id, store });
    expect(filed.folderId).toBe(folder.id);
    expect((await store.findFolder(folder.id))?.imageCount).toBe(1);

    const unfiled = await updateNativeImage({ assetId: image, folderId: null, store });
    expect(unfiled.folderId).toBeNull();
    expect((await store.findFolder(folder.id))?.imageCount).toBe(0);
  });

  it("starts every picture, new or already in the library, as not in a folder", async () => {
    const image = await seedImage();
    expect((await store.findImage(image))?.folderId).toBeNull();
  });

  it("refuses a folder that is not there, rather than filing a picture nowhere", async () => {
    const image = await seedImage();
    await expect(
      updateNativeImage({ assetId: image, folderId: newId(), store }),
    ).rejects.toMatchObject({ code: "SIGNAGE_NOT_FOUND" });
    expect((await store.findImage(image))?.folderId).toBeNull();
  });

  it("writes nothing when a picture is already where it is asked to go", async () => {
    const folder = await createImageFolder({ name: "Youth", newId, store });
    const image = await seedImage();
    await updateNativeImage({ assetId: image, folderId: folder.id, store });
    const calls: string[] = [];
    const original = store.updateImage.bind(store);
    store.updateImage = (...args) => {
      calls.push("write");
      return original(...args);
    };

    await updateNativeImage({ assetId: image, folderId: folder.id, store });
    expect(calls).toEqual([]);
  });

  it("does not disturb the name or expiry of a picture it files", async () => {
    const folder = await createImageFolder({ name: "Youth", newId, store });
    const image = await seedImage("Camp.png");
    await updateNativeImage({ assetId: image, folderId: folder.id, store });
    expect(await store.findImage(image)).toMatchObject({
      displayName: "Camp.png",
      expiresAt: null,
      folderId: folder.id,
    });
  });
});

describe("deleting a folder", () => {
  it("files its pictures back to none and never deletes one", async () => {
    const folder = await createImageFolder({ name: "Temporary", newId, store });
    const first = await seedImage("A.png");
    const second = await seedImage("B.png");
    await updateNativeImage({ assetId: first, folderId: folder.id, store });
    await updateNativeImage({ assetId: second, folderId: folder.id, store });

    await deleteImageFolder({ folderId: folder.id, store });

    expect(await store.listFolders()).toEqual([]);
    expect(await store.findImage(first)).toMatchObject({ displayName: "A.png", folderId: null });
    expect(await store.findImage(second)).toMatchObject({ displayName: "B.png", folderId: null });
    expect(await store.listImages()).toHaveLength(2);
  });

  it("says so when the folder is already gone", async () => {
    await expect(deleteImageFolder({ folderId: newId(), store })).rejects.toMatchObject({
      code: "SIGNAGE_NOT_FOUND",
    });
  });

  it("frees the name for a new folder", async () => {
    const folder = await createImageFolder({ name: "Reusable", newId, store });
    await deleteImageFolder({ folderId: folder.id, store });
    await expect(createImageFolder({ name: "Reusable", newId, store })).resolves.toMatchObject({
      name: "Reusable",
    });
  });
});

describe("the production store over the Module Database ABI", () => {
  const FOLDER = "00000000-0000-4000-8000-000000000f01";

  function storeWith(respond: Parameters<typeof createFakeAbiExecutor>[0]): {
    readonly store: SignageStore;
    readonly fake: ReturnType<typeof createFakeAbiExecutor>;
  } {
    const fake = createFakeAbiExecutor(respond);
    return { fake, store: createSignageStore(fake.executor) };
  }

  it("counts what is in each folder from a grouped query, and orders folders by lowercase name", async () => {
    const { fake, store: production } = storeWith((statement) => {
      if (statement.summary === "select signage_image_folders") {
        return [{ created_at: "2026-10-08 12:34:56.789+00", id: FOLDER, name: "Sermons" }];
      }
      if (statement.summary === "select signage_image_assets") {
        return [{ "count(*)": "3", folder_id: FOLDER }];
      }
      return [];
    });

    expect(await production.listFolders()).toEqual([
      {
        createdAt: new Date("2026-10-08T12:34:56.789Z"),
        id: FOLDER,
        imageCount: 3,
        name: "Sermons",
      },
    ]);
    const texts = fake.statements.map((statement) => statement.text);
    expect(texts.some((text) => /order by lower\(/iu.test(text))).toBe(true);
    expect(texts.some((text) => /group by/iu.test(text))).toBe(true);
  });

  it("reports a name that is already taken as Signage's own conflict, not a database error", async () => {
    const { store: production } = storeWith((statement) => {
      if (statement.summary === "insert signage_image_folders") {
        throw new ModuleDatabaseError("MODULE_DATABASE_QUERY_FAILED", { sqlState: "23505" });
      }
      return [];
    });

    const failure = await production.insertFolder({ id: FOLDER, name: "Sermons" }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(SignageStoreConflict);
    expect((failure as SignageStoreConflict).guarantee).toBe("imageFolder.name");
  });

  it("deletes only the folder row, leaving the pictures to the foreign key", async () => {
    const { fake, store: production } = storeWith(() => []);
    await production.deleteFolder(FOLDER);

    expect(fake.statements.map((statement) => statement.summary)).toEqual([
      "delete signage_image_folders",
    ]);
  });

  it("files a picture by writing its folder and nothing else of its identity", async () => {
    const { fake, store: production } = storeWith(() => []);
    await production.updateImage("00000000-0000-4000-8000-000000000101", { folderId: FOLDER });

    const [statement] = fake.statements;
    expect(statement?.summary).toBe("update signage_image_assets");
    expect(statement?.text).toContain('"folder_id"');
    expect(statement?.text).not.toContain('"content_sha256"');
    expect(statement?.text).not.toContain('"original_object_key"');
  });
});
