import type { ModuleHttpRouteRegistrar } from "@ekklesia/module-sdk";
import { signageBoundary } from "../errors.js";
import { readJsonObject, requireUuidParam, requiredString } from "../http.js";
import { createImageFolder, deleteImageFolder, renameImageFolder } from "../images/folders.js";
import { createSignageStore } from "../store/drizzle.js";
import type { StoredImageFolder } from "../store/types.js";

function describe(folder: StoredImageFolder): Record<string, unknown> {
  return {
    createdAt: folder.createdAt.toISOString(),
    id: folder.id,
    imageCount: folder.imageCount,
    name: folder.name,
  };
}

/**
 * Image folders: listing is for anyone who may see Signage; changing them is image management, the same
 * permission as renaming or deleting an image. Nothing here touches object storage.
 */
export function registerFolderRoutes(http: ModuleHttpRouteRegistrar): void {
  http.route({
    method: "GET",
    path: "/image-folders",
    permission: "signage.view",
    maxBodyBytes: 0,
    handler(_request, context) {
      return signageBoundary(async () => {
        const folders = await createSignageStore(context.services.database).listFolders();
        return Response.json({ folders: folders.map(describe) });
      });
    },
  });

  http.route({
    method: "POST",
    path: "/image-folders",
    permission: "signage.assets.manage",
    maxBodyBytes: 2048,
    handler(request, context) {
      return signageBoundary(async () => {
        const body = await readJsonObject(request);
        const folder = await createImageFolder({
          name: requiredString(body, "name", { maxLength: 200 }),
          store: createSignageStore(context.services.database),
        });
        return Response.json({ folder: describe(folder) }, { status: 201 });
      });
    },
  });

  http.route({
    method: "PATCH",
    path: "/image-folders/:folderId",
    permission: "signage.assets.manage",
    maxBodyBytes: 2048,
    handler(request, context) {
      return signageBoundary(async () => {
        const folderId = requireUuidParam(context, "folderId");
        const body = await readJsonObject(request);
        const folder = await renameImageFolder({
          folderId,
          name: requiredString(body, "name", { maxLength: 200 }),
          store: createSignageStore(context.services.database),
        });
        return Response.json({ folder: describe(folder) });
      });
    },
  });

  http.route({
    method: "DELETE",
    path: "/image-folders/:folderId",
    permission: "signage.assets.manage",
    maxBodyBytes: 0,
    handler(_request, context) {
      return signageBoundary(async () => {
        await deleteImageFolder({
          folderId: requireUuidParam(context, "folderId"),
          store: createSignageStore(context.services.database),
        });
        return new Response(null, { status: 204 });
      });
    },
  });
}
