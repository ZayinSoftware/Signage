import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ingestNativeImage } from "../src/server/images/service.js";
import { SIGNAGE_NATIVE_LIBRARY_SOURCE } from "../src/server/providers/native-provider.js";
import {
  createSignageModuleRuntime,
  SIGNAGE_DISPLAY_CHANNEL,
  SIGNAGE_MANAGEMENT_CHANNEL,
  type SignageModuleRuntime,
} from "../src/server/runtime.js";
import { addProviderSource, addSlot, createTimeline } from "../src/server/timelines/service.js";
import { SIGNAGE_NATIVE_PROVIDER_ID } from "../src/shared/native-images.js";
import { createFakeStorage, type FakeStorage } from "./support/fake-storage.js";
import { announcementsFixture } from "./support/fixture-provider.js";
import { makeImage } from "./support/images.js";
import { createMemorySignageStore, type MemorySignageStore } from "./support/memory-store.js";
import {
  type CapturedRegistration,
  fakeHandlerContext,
  findRoute,
} from "./support/module-harness.js";

/** The runtime and its routes build their store from the platform's database executor. Here every
 * one of them gets the same in-memory store, so a route and playback see one set of groups, as they
 * do over one database. */
const stores = vi.hoisted(() => ({ current: undefined as unknown }));
vi.mock("../src/server/store/drizzle.js", () => ({ createSignageStore: () => stores.current }));

describe("the running module", () => {
  let store: MemorySignageStore;
  let runtime: SignageModuleRuntime;
  let routes: CapturedRegistration["routes"];
  let published: { channel: string; payload: unknown }[];
  let storage: FakeStorage;

  beforeEach(async () => {
    storage = createFakeStorage();
    store = createMemorySignageStore();
    stores.current = store;
    published = [];
    routes = [];
    runtime = createSignageModuleRuntime();
    const base = fakeHandlerContext();
    await runtime.definition.register?.({
      capabilities: { provide: () => undefined, resolve: () => undefined },
      config: base.config,
      http: { route: (definition) => routes.push(definition) },
      moduleId: "signage",
      realtime: { channel: () => undefined },
    });
    await runtime.definition.start?.({
      ...base,
      realtime: {
        publish: (channel: string, payload: unknown) => published.push({ channel, payload }),
      },
    } as never);
  });

  afterEach(async () => {
    await runtime.definition.stop?.({} as never);
  });

  function publishedGroups(channel: string): readonly string[] {
    const latest = published.filter((entry) => entry.channel === channel).at(-1)?.payload as
      | { readonly groups: readonly { readonly groupId: string }[] }
      | undefined;
    return (latest?.groups ?? []).map((group) => group.groupId);
  }

  async function call(
    method: string,
    path: string,
    body?: unknown,
    params = {},
  ): Promise<Response> {
    const route = findRoute({ channels: [], provided: new Map(), routes }, method, path);
    const request = new Request("https://signage.invalid/", {
      method,
      ...(body === undefined
        ? {}
        : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
    });
    return (await route.handler(request, fakeHandlerContext({ params, storage }))) as Response;
  }

  it("plays another module's content as soon as that module registers", async () => {
    // The order every restart has: Signage starts first, and looks before the provider is there.
    const [main] = await store.listChannelGroups();
    const groupId = main?.group.id ?? "";
    const { timeline } = await createTimeline({ name: "Sunday", newId: randomUUID, store });
    const timelineId = timeline.id;
    const { sources } = await addProviderSource({
      label: "Announcements",
      newId: randomUUID,
      providerId: "fixture.announcements",
      sourceId: "active-slides",
      store,
      timelineId,
    });
    await addSlot({
      newId: randomUUID,
      source: { sourceId: sources[0]?.id ?? "" },
      store,
      timelineId,
    });
    const activate = await call("POST", "/playback/:groupId/activate", { timelineId }, { groupId });
    expect(await activate.json()).toMatchObject({ transport: "idle" });

    runtime.registry.capability.register(announcementsFixture().registration);

    await vi.waitFor(async () => {
      expect((await store.findChannelGroup(groupId))?.playback.currentSelectionId).not.toBeNull();
    });
  });

  it("tells playback when one of Signage's own images is deleted or gets a last day", async () => {
    const [main] = await store.listChannelGroups();
    const groupId = main?.group.id ?? "";
    const ids: string[] = [];
    // Different bytes, or content addressing would make them one image.
    for (const height of [900, 1000, 1080]) {
      const bytes = await makeImage({ format: "png", height, width: 1920 });
      const name = `${height}.png`;
      const { image } = await ingestNativeImage({
        bytes,
        displayName: name,
        expiresAt: null,
        filename: name,
        storage,
        store,
      });
      ids.push(image.id);
    }
    const { timeline } = await createTimeline({ name: "Lobby", newId: randomUUID, store });
    const timelineId = timeline.id;
    const { sources } = await addProviderSource({
      label: "All Signage images",
      newId: randomUUID,
      providerId: SIGNAGE_NATIVE_PROVIDER_ID,
      sourceId: SIGNAGE_NATIVE_LIBRARY_SOURCE,
      store,
      timelineId,
    });
    const sourceId = sources[0]?.id ?? "";
    await addSlot({ newId: randomUUID, source: { sourceId }, store, timelineId });
    await call("POST", "/playback/:groupId/activate", { timelineId }, { groupId });
    await call("POST", "/playback/:groupId/next", undefined, { groupId });
    await call("POST", "/playback/:groupId/next", undefined, { groupId });
    const played = await store.listSelections(groupId, 10);
    expect(played.map((selection) => selection.itemId).sort()).toEqual([...ids].sort());
    // Neither of these is on screen any more.
    const [, second, first] = played;

    const expiresAt = "2099-12-24T00:00:00.000Z";
    const changed = await call(
      "PATCH",
      "/images/:imageId",
      { expiresAt },
      { imageId: second?.itemId },
    );
    const deleted = await call("DELETE", "/images/:imageId", undefined, {
      imageId: first?.itemId,
    });
    expect([changed.status, deleted.status]).toEqual([200, 204]);

    await vi.waitFor(async () => {
      expect(await store.listSelections(groupId, 10)).toMatchObject([
        { availableUntil: null, withdrawn: false },
        { availableUntil: new Date(expiresAt), withdrawn: false },
        { withdrawn: true },
      ]);
    });
  });

  it("stops publishing a channel group when it is deleted", async () => {
    const [main] = await store.listChannelGroups();
    const created = await call("POST", "/channel-groups", { name: "Foyer" });
    const foyer = ((await created.json()) as { id: string }).id;
    await call("POST", "/playback/:groupId/blackout", { on: true }, { groupId: foyer });
    expect(publishedGroups(SIGNAGE_DISPLAY_CHANNEL)).toContain(foyer);

    const response = await call("DELETE", "/channel-groups/:groupId", undefined, {
      groupId: foyer,
    });

    expect(response.status).toBe(204);
    // Every later message would carry the deleted group too, until the next restart.
    expect(publishedGroups(SIGNAGE_DISPLAY_CHANNEL)).toEqual([main?.group.id]);
    expect(publishedGroups(SIGNAGE_MANAGEMENT_CHANNEL)).toEqual([main?.group.id]);
  });
});
