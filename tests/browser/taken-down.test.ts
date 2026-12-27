// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest";
import { resolveOffline, snapshotFrom } from "../../src/browser/offline.js";
import { createMemoryMediaCache, createMemoryStore } from "../../src/browser/storage.js";
import { createDisplayController } from "../../src/display/controller.js";
import {
  buildDisplayChannelState,
  SIGNAGE_DISPLAY_SELECTION_LIMIT,
} from "../../src/server/display/state.js";
import {
  createPlaybackService,
  type PlaybackSnapshot,
  type SignagePlaybackService,
} from "../../src/server/playback/service.js";
import {
  createProviderRegistry,
  type SignageProviderRegistry,
} from "../../src/server/providers/registry.js";
import type { StoredImage, StoredProviderSource } from "../../src/server/store/types.js";
import { addProviderSource, addSlot, createTimeline } from "../../src/server/timelines/service.js";
import type { ViewerSessionResponse } from "../../src/shared/display-protocol.js";
import { SIGNAGE_DEFAULT_SETTINGS } from "../../src/shared/settings.js";
import { createFakeStorage } from "../support/fake-storage.js";
import { announcementsFixture, type FixtureProvider } from "../support/fixture-provider.js";
import { createMemorySignageStore, type MemorySignageStore } from "../support/memory-store.js";
import { createFakeHost, jsonResponse } from "./support/fake-host.js";

/**
 * What was taken down stays down.
 *
 * Staff take something down because it is wrong or cancelled, so it is the worst thing for a screen
 * to bring back. The server used to look only at the slide that was up at that moment. An item shown
 * a minute earlier kept its old answer among the ones a display is sent, and a display that lost its
 * network played it again.
 *
 * The real playback service answers the real offline arithmetic and the real display here, because
 * neither side was wrong by its own account.
 */

const SLIDE_MS = 5000;
const ANNOUNCEMENTS = "fixture.announcements";
const HEADLINES = { giving: "Giving", greeting: "Good morning", welcome: "Welcome" };
const WELCOME = { id: "welcome", label: "", payload: { headline: HEADLINES.welcome } };
const GREETING = { id: "greeting", label: "", payload: { headline: HEADLINES.greeting } };
const GIVING = { id: "giving", label: "", payload: { headline: HEADLINES.giving } };

/** An image an operator can hold over everything. */
function readyImage(id: string, createdAtMs: number): StoredImage {
  return {
    contentSha256: "a".repeat(64),
    createdAt: new Date(createdAtMs),
    displayName: "Hold",
    encodedHeight: 1080,
    encodedWidth: 1920,
    expiresAt: null,
    folderId: null,
    hasAlpha: false,
    height: 1080,
    id,
    orientation: null,
    originalByteSize: 1,
    originalContentType: "image/png",
    originalFilename: "hold.png",
    originalObjectKey: "assets/hold/original.png",
    renditions: [],
    status: "ready",
    width: 1920,
  };
}

describe("something that is taken down or changed", () => {
  let clock: number;
  let counter: number;
  let store: MemorySignageStore;
  let registry: SignageProviderRegistry;
  let service: SignagePlaybackService;
  let announcements: FixtureProvider;
  let published: PlaybackSnapshot[];
  let endSlide: (() => void) | undefined;
  let groupId: string;

  const newId = () => {
    counter += 1;
    return `00000000-0000-4000-8000-${String(counter).padStart(12, "0")}`;
  };

  beforeEach(async () => {
    clock = Date.parse("2026-08-30T15:00:00.000Z");
    counter = 0;
    published = [];
    endSlide = undefined;
    store = createMemorySignageStore({ now: () => new Date(clock) });
    registry = createProviderRegistry({ now: () => new Date(clock), timeoutMs: 50 });
    announcements = announcementsFixture();
    registry.capability.register(announcements.registration);
    service = createPlaybackService({
      newId,
      now: () => clock,
      onSnapshot: (snapshot) => published.push(snapshot),
      registry,
      setTimer: (handler) => {
        endSlide = handler;
        return handler;
      },
      settings: SIGNAGE_DEFAULT_SETTINGS,
      store,
    });
    await service.start();
    groupId = (await service.ensureDefaultGroup()).group.id;
  });

  async function settle(): Promise<void> {
    for (let index = 0; index < 12; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  async function nextSlide(): Promise<void> {
    clock += SLIDE_MS;
    endSlide?.();
    await settle();
  }

  /** A timeline that has the announcements added to it so many times, each going round by itself. */
  async function timelineWith(additions: number) {
    const { timeline } = await createTimeline({ name: "Lobby", newId, store });
    const timelineId = timeline.id;
    let sources: readonly StoredProviderSource[] = [];
    for (let count = 0; count < additions; count += 1) {
      ({ sources } = await addProviderSource({
        label: "Announcements",
        newId,
        providerId: ANNOUNCEMENTS,
        sourceId: "active-slides",
        store,
        timelineId,
      }));
    }
    return { sources, timelineId };
  }

  /** Plays the announcements in rotation, from as many slots as asked. */
  async function play(slots = 1): Promise<void> {
    const { sources, timelineId } = await timelineWith(1);
    for (let count = 0; count < slots; count += 1) {
      await addSlot({ newId, source: { sourceId: sources[0]?.id ?? "" }, store, timelineId });
    }
    await service.activate(groupId, timelineId, "now");
  }

  /** "welcome" and "greeting" have been up, and "giving" is. */
  async function playToTheThird(slots = 1): Promise<void> {
    await play(slots);
    await nextSlide();
    await nextSlide();
    expect(await currentItem()).toBe("giving");
    published = [];
  }

  async function currentItem(): Promise<string | undefined> {
    const { currentSelectionId } = await service.snapshot(groupId);
    return (await store.findSelection(currentSelectionId ?? ""))?.itemId;
  }

  /** What the server sends a screen now. */
  async function stateNow() {
    const [channel] = (await store.findChannelGroup(groupId))?.channels ?? [];
    if (!channel) {
      throw new Error("Expected a channel.");
    }
    return buildDisplayChannelState({
      atMs: clock,
      channel,
      playback: await service.snapshot(groupId),
      registry,
      settings: { ...SIGNAGE_DEFAULT_SETTINGS, crossfadeMs: 0 },
      storage: createFakeStorage(),
      store,
    });
  }

  /** The headlines a screen shows over the next dozen slides if its network goes now. */
  async function headlinesOffline(): Promise<ReadonlySet<unknown>> {
    const snapshot = snapshotFrom({ ...(await stateNow()), localNowMs: clock });
    const headlines = new Set<unknown>();
    for (let slide = 0; slide < 12; slide += 1) {
      const { resolution } = resolveOffline({ atMs: clock + slide * SLIDE_MS, snapshot });
      if (resolution.kind === "selection") {
        headlines.add((resolution.selection.payload as { headline: string }).headline);
      }
    }
    return headlines;
  }

  async function takeDown(itemId: string): Promise<void> {
    announcements.withdraw(itemId);
    await service.invalidate({ itemId, providerId: ANNOUNCEMENTS });
  }

  describe("while another slide is up", () => {
    it("is not brought back by a screen that loses its network", async () => {
      await playToTheThird();
      expect(await headlinesOffline()).toEqual(new Set(Object.values(HEADLINES)));
      const before = await service.snapshot(groupId);

      await takeDown("welcome");

      expect(await headlinesOffline()).toEqual(new Set([HEADLINES.greeting, HEADLINES.giving]));
      // The slide that is up is not touched, and every screen hears there is something to fetch.
      const after = await service.snapshot(groupId);
      expect(after).toEqual({ ...before, revision: before.revision + 1 });
      expect(published).toEqual([after]);
    });

    it("is shown with its corrected words, not the ones from before", async () => {
      await playToTheThird();

      announcements.reviseItem("welcome", { headline: "Welcome at 11" });
      await service.invalidate({ itemId: "welcome", providerId: ANNOUNCEMENTS });

      const { giving, greeting } = HEADLINES;
      expect(await headlinesOffline()).toEqual(new Set(["Welcome at 11", greeting, giving]));
    });

    it("is shown again once it is put back, though nothing about it changed", async () => {
      await playToTheThird();
      await takeDown("welcome");

      announcements.restore("welcome");
      await service.invalidate({ itemId: "welcome", providerId: ANNOUNCEMENTS });

      expect(await headlinesOffline()).toEqual(new Set(Object.values(HEADLINES)));
    });

    it("is passed over while it is not available, and no longer", async () => {
      await playToTheThird();
      announcements.setItems([GIVING]);
      await service.invalidate({ providerId: ANNOUNCEMENTS });
      expect(await headlinesOffline()).toEqual(new Set([HEADLINES.giving]));

      // Told again with nothing new to say, it wakes nobody.
      published = [];
      clock += 1000;
      await service.invalidate({ providerId: ANNOUNCEMENTS });
      expect(published).toEqual([]);

      announcements.setItems([WELCOME, GIVING]);
      await service.invalidate({ providerId: ANNOUNCEMENTS });
      expect(await headlinesOffline()).toEqual(new Set([HEADLINES.welcome, HEADLINES.giving]));
    });

    it("is asked about once, and corrected in every slot that would go on from it", async () => {
      // Three slots share a rotation of four, so "welcome" comes round in another slot.
      await playToTheThird(3);
      await nextSlide();
      await nextSlide();
      expect(await currentItem()).toBe("welcome");
      await nextSlide();
      announcements.refreshRequests.length = 0;

      await takeDown("welcome");

      expect(announcements.refreshRequests).toHaveLength(1);
      const { selections } = await stateNow();
      const answers = selections.filter((selection) => selection.itemId === "welcome");
      expect(new Set(answers.map((selection) => selection.slotId)).size).toBe(2);
      expect(answers.map((selection) => selection.withdrawn)).toEqual([true, true]);
      expect(await headlinesOffline()).not.toContain(HEADLINES.welcome);
    });

    it("is asked about with everything else at once when the notice names no item", async () => {
      await playToTheThird();
      announcements.refreshRequests.length = 0;
      announcements.hang(true);

      const told = service.invalidate({ providerId: ANNOUNCEMENTS });
      await new Promise((resolve) => setTimeout(resolve, 0));

      // None has answered and all have been asked: a slow provider costs one deadline, not three.
      const asked = announcements.refreshRequests.map((request) => request.itemId);
      expect(asked.sort()).toEqual(["giving", "greeting", "welcome"]);
      await told;
      // A failure erases nothing.
      expect(await headlinesOffline()).toEqual(new Set(Object.values(HEADLINES)));
    });

    it("is not what an operator goes back to", async () => {
      await playToTheThird();
      await takeDown("greeting");

      await service.previous(groupId);
      expect(await currentItem()).toBe("welcome");

      // With nothing further back that may still be shown, the slide stays.
      const before = await service.snapshot(groupId);
      expect(await service.previous(groupId)).toEqual(before);
    });

    it("is not what an operator goes back to, however often and long ago it was up", async () => {
      // Each has been up twice in the one slot, and only its last time is what a screen goes on from.
      announcements.setItems([WELCOME, GREETING, GIVING]);
      await play();
      for (let slide = 0; slide < 6; slide += 1) {
        await nextSlide();
      }
      expect(await currentItem()).toBe("welcome");
      await nextSlide();
      expect(await currentItem()).toBe("greeting");
      await takeDown("welcome");
      announcements.reviseItem("giving", { headline: "Giving online" });
      await service.invalidate({ itemId: "giving", providerId: ANNOUNCEMENTS });

      const seen: unknown[] = [];
      for (let press = 0; press < 6; press += 1) {
        const { currentSelectionId } = await service.previous(groupId);
        const selection = await store.findSelection(currentSelectionId ?? "");
        seen.push(selection?.variants[0]?.payload);
      }

      // Back through both rounds, past every "welcome", and with today's words.
      const { greeting } = HEADLINES;
      expect(seen).toEqual(
        ["Giving online", greeting, "Giving online", greeting, greeting, greeting].map(
          (headline) => ({ headline }),
        ),
      );
    });

    it("is not gone back to when it was up longer ago than any screen remembers", async () => {
      await play();
      expect(await currentItem()).toBe("welcome");
      announcements.setItems([GREETING, GIVING]);
      for (let slide = 0; slide < SIGNAGE_DISPLAY_SELECTION_LIMIT + 1; slide += 1) {
        await nextSlide();
      }
      announcements.setItems([WELCOME, GREETING, GIVING]);
      await takeDown("welcome");

      const seen = new Set<string | undefined>();
      for (let press = 0; press < SIGNAGE_DISPLAY_SELECTION_LIMIT + 5; press += 1) {
        await service.previous(groupId);
        seen.add(await currentItem());
      }
      expect(seen).toEqual(new Set(["greeting", "giving"]));
    });

    it("is noticed when an operator goes back, even if its module told nobody", async () => {
      await play();
      await nextSlide();
      announcements.withdraw("welcome");
      published = [];

      const snapshot = await service.previous(groupId);

      expect(await currentItem()).toBe("greeting");
      expect(published).toEqual([snapshot]);
      expect(await headlinesOffline()).not.toContain(HEADLINES.welcome);
    });

    it("does not come back from under a held image, or when playback goes on", async () => {
      const hold = "00000000-0000-4000-8000-00000000ffff";
      store.images.set(hold, readyImage(hold, clock));
      const freezes = [
        {
          freeze: () => service.setStaticHold(groupId, hold),
          goOn: () => service.setStaticHold(groupId, null),
        },
        { freeze: () => service.pause(groupId), goOn: () => service.resume(groupId) },
      ];
      announcements.setItems([WELCOME, GREETING, GIVING]);
      await play();
      for (const { freeze, goOn } of freezes) {
        const itemId = (await currentItem()) ?? "";
        const { currentSelectionId } = await service.snapshot(groupId);

        // Still good, it goes on with what was left of it.
        clock += 1000;
        await freeze();
        clock += 60_000;
        const on = await goOn();
        expect(on.currentSelectionId).toBe(currentSelectionId);
        expect(on.deadlineAtMs).toBe(clock + SLIDE_MS - 1000);

        await freeze();
        await takeDown(itemId);
        const after = await goOn();
        expect(await currentItem()).not.toBe(itemId);
        expect(after.deadlineAtMs).toBe(clock + SLIDE_MS);
        announcements.restore(itemId);
      }
    });

    it("is noticed by the slide that is up, when an operator can't go back to it", async () => {
      announcements.setItems([WELCOME]);
      await play();
      await nextSlide();
      announcements.withdraw("welcome");
      published = [];

      const before = await service.snapshot(groupId);
      const after = await service.previous(groupId);

      expect(after.currentSelectionId).toBe(before.currentSelectionId);
      expect((await store.findSelection(after.currentSelectionId ?? ""))?.withdrawn).toBe(true);
      expect(published).toEqual([after]);
    });

    it("is asked about by a notice for everything only where a screen can still show it", async () => {
      announcements.setItems([WELCOME, GREETING]);
      await play();
      announcements.setItems([GREETING, GIVING]);
      for (let slide = 0; slide < SIGNAGE_DISPLAY_SELECTION_LIMIT + 4; slide += 1) {
        await nextSlide();
      }
      announcements.refreshRequests.length = 0;
      await service.invalidate({ providerId: ANNOUNCEMENTS });
      const asked = announcements.refreshRequests.map((request) => request.itemId);
      expect(asked.sort()).toEqual(["giving", "greeting"]);

      // An operator can go back further than that, and then a screen does show it.
      for (let press = 0; press < SIGNAGE_DISPLAY_SELECTION_LIMIT + 2; press += 1) {
        await service.previous(groupId);
      }
      const { currentSelectionId } = await service.snapshot(groupId);
      const { itemId } = (await store.findSelection(currentSelectionId ?? "")) ?? {};
      announcements.withdraw(itemId ?? "");
      await service.invalidate({ providerId: ANNOUNCEMENTS });
      expect((await store.findSelection(currentSelectionId ?? ""))?.withdrawn).toBe(true);
    });

    describe("when each has been up twice, and an operator goes back while its module can't answer", () => {
      /** The headlines of so many presses. */
      async function goBack(presses: number): Promise<unknown[]> {
        const seen: unknown[] = [];
        for (let press = 0; press < presses; press += 1) {
          const { currentSelectionId } = await service.previous(groupId);
          const selection = await store.findSelection(currentSelectionId ?? "");
          const payload = selection?.variants[0]?.payload as { headline: string } | undefined;
          seen.push(payload?.headline);
        }
        return seen;
      }

      beforeEach(async () => {
        announcements.setItems([WELCOME, GREETING, GIVING]);
        await playToTheThird();
        await nextSlide();
        await nextSlide();
        await nextSlide();
        expect(await currentItem()).toBe("giving");
      });

      const { giving, greeting, welcome } = HEADLINES;

      it("stays down, though its first time up was never marked", async () => {
        await takeDown("greeting");
        announcements.failNext(1000);

        // Past both times it was up, to the oldest slide there is, and no further.
        expect(await goBack(4)).toEqual([welcome, giving, welcome, welcome]);
      });

      it("stays down when its module had said so only to an operator who went back", async () => {
        expect(await goBack(3)).toEqual([greeting, welcome, giving]);
        announcements.withdraw("greeting");

        expect(await goBack(1)).toEqual([welcome]);

        // A screen would go on from the newer one, which nobody had asked about.
        expect(await headlinesOffline()).toEqual(new Set([welcome, giving]));
        announcements.failNext(1000);
        await nextSlide();
        expect(await goBack(1)).not.toContain(greeting);
      });

      it("stays down when its module had said so only to a reload", async () => {
        expect(await goBack(4)).toEqual([greeting, welcome, giving, greeting]);
        announcements.withdraw("greeting");

        await service.reload(groupId);

        expect(await headlinesOffline()).toEqual(new Set([welcome, giving]));
      });

      it("has its corrected words", async () => {
        announcements.reviseItem("greeting", { headline: "Good evening" });
        await service.invalidate({ itemId: "greeting", providerId: ANNOUNCEMENTS });
        announcements.failNext(1000);

        expect(await goBack(4)).toEqual(["Good evening", welcome, giving, "Good evening"]);
      });

      it("has the words it was last shown with, though its module told nobody", async () => {
        announcements.reviseItem("welcome", { headline: "Welcome back" });
        await nextSlide();
        announcements.failNext(1000);

        expect(await goBack(3)).toEqual([giving, greeting, "Welcome back"]);
      });

      it("stays down when it was up longer ago than any screen remembers", async () => {
        announcements.setItems([GREETING, GIVING]);
        for (let slide = 0; slide < SIGNAGE_DISPLAY_SELECTION_LIMIT; slide += 1) {
          await nextSlide();
        }
        announcements.setItems([WELCOME, GREETING, GIVING]);
        await takeDown("welcome");
        announcements.failNext(1000);

        const seen = await goBack(SIGNAGE_DISPLAY_SELECTION_LIMIT + 6);
        expect(new Set(seen)).toEqual(new Set([greeting, giving]));
      });
    });

    it("stays down after a notice for everything, when it was up longer ago than any screen remembers", async () => {
      const { giving, greeting } = HEADLINES;
      announcements.setItems([WELCOME, GREETING, GIVING]);
      await play();
      for (let slide = 0; slide < 8; slide += 1) {
        await nextSlide();
      }
      announcements.setItems([GREETING, GIVING]);
      for (let slide = 0; slide < SIGNAGE_DISPLAY_SELECTION_LIMIT + 2; slide += 1) {
        await nextSlide();
      }
      announcements.setItems([WELCOME, GREETING, GIVING]);

      // Back to the second of the three times it was up. No screen holds the third any more either.
      for (let times = 0; times < 2; ) {
        await service.previous(groupId);
        times += (await currentItem()) === "welcome" ? 1 : 0;
      }
      announcements.withdraw("welcome");
      await service.invalidate({ providerId: ANNOUNCEMENTS });
      announcements.failNext(1000);

      const seen: unknown[] = [];
      for (let press = 0; press < 3; press += 1) {
        const { currentSelectionId } = await service.previous(groupId);
        seen.push((await store.findSelection(currentSelectionId ?? ""))?.variants[0]?.payload);
      }
      expect(seen).toEqual([giving, greeting, greeting].map((headline) => ({ headline })));
    });

    describe("when a timeline has the same announcements twice", () => {
      let scopes: readonly string[];

      beforeEach(async () => {
        announcements.setItems([WELCOME, GREETING]);
        const { sources, timelineId } = await timelineWith(2);
        scopes = sources.map((source) => source.selectionScope);
        for (const { id } of sources) {
          await addSlot({ newId, source: { sourceId: id }, store, timelineId });
        }
        await service.activate(groupId, timelineId, "now");
      });

      it("is passed over only where it is not available, when an operator goes back", async () => {
        const first = await service.snapshot(groupId);
        await nextSlide();
        await nextSlide();
        expect(await currentItem()).toBe("greeting");

        // "welcome" was up from both. The second has nothing any more, and the first still does.
        announcements.endScope(scopes[1] ?? "");
        const back = await service.previous(groupId);

        expect(back.currentSelectionId).toBe(first.currentSelectionId);
      });

      it("stays down in both, though its module was asked about one", async () => {
        await nextSlide();
        await nextSlide();
        await nextSlide();
        expect(await currentItem()).toBe("greeting");
        announcements.withdraw("greeting");
        announcements.refreshRequests.length = 0;

        await service.previous(groupId);

        expect(await currentItem()).toBe("welcome");
        const asked = announcements.refreshRequests.filter(({ itemId }) => itemId === "greeting");
        expect(asked.map((request) => request.selectionScopeId)).toEqual([scopes[0]]);
        expect(await headlinesOffline()).toEqual(new Set([HEADLINES.welcome]));
      });

      it("stays down in both, though its module could answer only one of the two times", async () => {
        await nextSlide();
        await nextSlide();
        await nextSlide();
        announcements.failNext(1);

        await takeDown("greeting");

        expect(await headlinesOffline()).toEqual(new Set([HEADLINES.welcome]));
      });
    });

    it("can be gone back to while its module can't answer, if nobody took it down", async () => {
      await playToTheThird();
      announcements.failNext(1);

      await service.previous(groupId);

      expect(await currentItem()).toBe("greeting");
    });
  });

  describe("when nothing follows it", () => {
    let root: HTMLElement;
    let local: ReturnType<typeof createMemoryStore>;
    let reachable: boolean;
    let drawable: boolean;
    let due: (() => void) | undefined;
    let waits: number[];
    /** Every timer that is armed, by its handle, and when it goes off. */
    let armed: Map<unknown, { readonly atMs: number; readonly handler: () => void }>;

    beforeEach(() => {
      waits = [];
      armed = new Map();
      announcements.setItems([WELCOME]);
      root = document.createElement("div");
      local = createMemoryStore();
      reachable = true;
      drawable = true;
      due = undefined;
    });

    /** A real display, answered by the real server for as long as that is reachable. Its module's
     * renderer works for as long as `drawable` says. */
    function display() {
      const host = createFakeHost({
        contributions: [
          {
            capability: "signage.slide-renderer",
            id: "fixture.announcements.slide",
            version: "1.0.0",
          },
        ],
        mount: ({ contributionId }) =>
          drawable
            ? {
                contributionId,
                mounted: true,
                unmount: () => Promise.resolve(),
                update: () => Promise.resolve(),
                version: "1.0.0",
              }
            : Promise.reject(new Error("renderer exploded")),
        permissions: ["signage.display.view"],
        routes: [],
      });
      Object.assign(host.context.api, {
        request: async (path: string) => {
          if (!reachable) {
            throw new TypeError("Failed to fetch");
          }
          if (path.endsWith("/display-state")) {
            return jsonResponse(await stateNow());
          }
          return jsonResponse({
            channelId: "chan-1",
            channelKey: "default",
            groupId,
            heartbeatIntervalMs: 60_000,
            viewerId: "11111111-1111-4111-8111-111111111111",
            viewerName: "Foyer",
          } satisfies ViewerSessionResponse);
        },
      });
      return createDisplayController({
        clearTimer: (handle) => armed.delete(handle),
        context: host.context,
        media: createMemoryMediaCache(),
        newViewerKey: () => "viewer-fixed-key-0001",
        now: () => clock,
        root,
        // The last timer armed is the one that matters: the next fetch, or the next look offline.
        setTimer: (handler, delayMs) => {
          due = handler;
          armed.set(handler, { atMs: clock + delayMs, handler });
          waits.push(delayMs);
          return handler;
        },
        store: local,
      });
    }

    async function look(): Promise<void> {
      due?.();
      await settle();
    }

    /** Time passes, and everything that was due by then happens. */
    async function elapse(ms: number): Promise<void> {
      clock += ms;
      for (const [handle, { atMs, handler }] of [...armed]) {
        if (atMs <= clock) {
          armed.delete(handle);
          handler();
        }
      }
      await settle();
    }

    it("leaves the wall when its slide ends, and not before", async () => {
      await play();
      const controller = display();
      await controller.start();
      await settle();

      await takeDown("welcome");
      await look();
      expect(controller.diagnostics().renderedSelectionId).toBeDefined();
      expect(root.dataset.slate).toBe("false");

      await nextSlide();
      await look();
      expect(controller.diagnostics().renderedSelectionId).toBeUndefined();
      expect(root.dataset.slate).toBe("false");
      await controller.stop();
    });

    it("leaves the wall when its own last day is over", async () => {
      announcements.setItems([
        { ...WELCOME, availableUntil: new Date(clock + SLIDE_MS - 1000).toISOString() },
      ]);
      await play();
      const controller = display();
      await controller.start();
      await settle();
      expect(root.dataset.slate).toBe("false");

      await nextSlide();
      await look();

      expect(controller.diagnostics().renderedSelectionId).toBeUndefined();
      expect(root.dataset.slate).toBe("false");
      await controller.stop();
    });

    it("leaves the wall black when the module has nothing now, and stays up when it fails", async () => {
      await play();
      const controller = display();
      await controller.start();
      await settle();

      // Its one slot is asked twice in a round.
      announcements.failNext(2);
      await nextSlide();
      expect(await currentItem()).toBeUndefined();
      await look();
      expect(controller.diagnostics().renderedSelectionId).toBeDefined();

      announcements.setItems([]);
      endSlide?.();
      await settle();
      waits = [];
      await look();
      expect(controller.diagnostics().renderedSelectionId).toBeUndefined();
      expect(root.dataset.slate).toBe("false");
      // It asks again by itself: a missed message must not leave a wall black for good.
      expect(waits).toEqual([4 * 60 * 1000]);
      announcements.setItems([WELCOME]);
      endSlide?.();
      await settle();
      await look();
      expect(controller.diagnostics().renderedSelectionId).toBeDefined();
      await controller.stop();
    });

    /** Without a network: at once, a slide later, and after a restart. */
    async function expectOffline(
      before: ReturnType<typeof display>,
      wall: { readonly headline: boolean; readonly slate: boolean },
    ): Promise<ReturnType<typeof display>> {
      const expectWall = (controller: typeof before) => {
        const { offline, renderedSelectionId, slate } = controller.diagnostics();
        expect({ headline: renderedSelectionId !== undefined, offline, slate }).toEqual({
          ...wall,
          offline: true,
        });
      };
      reachable = false;
      for (const laterMs of [1000, SLIDE_MS]) {
        clock += laterMs;
        await look();
        expectWall(before);
      }
      await before.stop();
      // A restarted screen is a new page.
      root = document.createElement("div");
      const after = display();
      await after.start();
      await settle();
      expectWall(after);
      return after;
    }

    /** Its timeline still plays and nobody took "welcome" down: its module just has nothing now. */
    async function goBlack(): Promise<ReturnType<typeof display>> {
      await play();
      const controller = display();
      await controller.start();
      await settle();
      expect(controller.diagnostics().renderedSelectionId).toBeDefined();
      announcements.setItems([]);
      await nextSlide();
      await look();
      expect(controller.diagnostics().renderedSelectionId).toBeUndefined();
      return controller;
    }

    it("stays black without a network and after a restart, until the server says otherwise", async () => {
      const after = await expectOffline(await goBlack(), { headline: false, slate: false });

      // Back, and there is still nothing. Then there is something.
      reachable = true;
      await look();
      expect(after.diagnostics().offline).toBe(false);
      expect(after.diagnostics().renderedSelectionId).toBeUndefined();
      announcements.setItems([WELCOME]);
      endSlide?.();
      await settle();
      await look();
      expect(after.diagnostics().renderedSelectionId).toBeDefined();
      await after.stop();
    });

    it("stays black without a network while a new timeline was still being asked", async () => {
      const controller = await goBlack();
      const between = await stateNow();
      await controller.apply({
        ...between,
        playback: { ...between.playback, emptyBecause: null },
      });

      const after = await expectOffline(controller, { headline: false, slate: false });
      await after.stop();
    });

    it("keeps saying that content failed without a network, instead of what was gone before", async () => {
      const controller = await goBlack();
      announcements.failNext(2);
      endSlide?.();
      await settle();
      await look();
      expect(root.dataset.slate).toBe("true");

      const after = await expectOffline(controller, { headline: false, slate: true });
      await after.stop();
    });

    it("remembers that content failed when that is all it ever heard", async () => {
      announcements.failNext(2);
      await play();
      const controller = display();
      await controller.start();
      await settle();
      expect(root.dataset.slate).toBe("true");

      const after = await expectOffline(controller, { headline: false, slate: true });
      await after.stop();
    });

    it("says that content failed once the slide it had kept is over, and brings nothing older back", async () => {
      // "welcome" was up before "greeting", and nobody took it down.
      const lastDay = clock + 2 * SLIDE_MS + 1000;
      announcements.setItems([
        WELCOME,
        { ...GREETING, availableUntil: new Date(lastDay).toISOString() },
      ]);
      await play();
      const { activeTimelineId } = await service.snapshot(groupId);
      const timelineOver = clock + 20 * SLIDE_MS;
      await store.updateTimeline(activeTimelineId ?? "", { eligibleUntil: new Date(timelineOver) });
      const controller = display();
      await controller.start();
      await settle();
      await nextSlide();
      await look();
      announcements.failNext(1000);
      await nextSlide();
      await look();
      expect(controller.diagnostics().renderedSelectionId).toBeDefined();
      expect(root.dataset.slate).toBe("false");

      clock = lastDay;
      await look();
      expect(root.dataset.slate).toBe("true");
      // Nor when the server restarts, and has yet to ask.
      const between = await stateNow();
      await controller.apply({
        ...between,
        playback: { ...between.playback, emptyBecause: null },
      });

      const after = await expectOffline(controller, { headline: false, slate: true });
      await elapse(timelineOver - clock);
      expect(after.diagnostics().renderedSelectionId).toBeUndefined();
      expect(root.dataset.slate).toBe("false");
      await after.stop();
    });

    it("leaves the wall without a network when it is over, though what follows can't be drawn", async () => {
      const lastDay = new Date(clock + 2 * SLIDE_MS).toISOString();
      announcements.setItems([WELCOME, { ...GREETING, availableUntil: lastDay }]);
      await play();
      const controller = display();
      await controller.start();
      await settle();
      await nextSlide();
      await look();
      expect(controller.diagnostics().renderedSelectionId).toBeDefined();

      reachable = false;
      drawable = false;
      await elapse(SLIDE_MS + 250);
      expect(controller.diagnostics().offline).toBe(true);
      expect(controller.diagnostics().renderedSelectionId).toBeUndefined();
      expect(root.dataset.slate).toBe("true");
      await controller.stop();
    });

    it("goes on with what it can draw, when it restarts without a network and can't draw its slide", async () => {
      announcements.setItems([WELCOME, GREETING]);
      await play();
      const before = display();
      await before.start();
      await settle();
      await nextSlide();
      await look();
      const shown = before.diagnostics().renderedSelectionId;
      await before.stop();

      reachable = false;
      drawable = false;
      const after = display();
      await after.start();
      await settle();
      expect(root.dataset.slate).toBe("true");
      drawable = true;

      await elapse(SLIDE_MS);
      const { renderedSelectionId } = after.diagnostics();
      expect(renderedSelectionId).toBeDefined();
      expect(renderedSelectionId).not.toBe(shown);
      expect(root.dataset.slate).toBe("false");
      await after.stop();
    });

    it("keeps a good slide without a network when its module failed, and a blackout over it", async () => {
      await play();
      const controller = display();
      await controller.start();
      await settle();
      announcements.failNext(2);
      await nextSlide();
      await service.setBlackout(groupId, true);
      await look();

      const after = await expectOffline(controller, { headline: true, slate: false });
      expect(root.dataset.blackout).toBe("true");
      await after.stop();
    });

    it("goes black when its timeline is over, and is black after a restart with no network", async () => {
      await play();
      const { activeTimelineId } = await service.snapshot(groupId);
      await store.updateTimeline(activeTimelineId ?? "", {
        eligibleUntil: new Date(clock + SLIDE_MS),
      });
      const before = display();
      await before.start();
      await settle();
      expect(before.diagnostics().renderedSelectionId).toBeDefined();

      await nextSlide();
      await look();
      expect(before.diagnostics().renderedSelectionId).toBeUndefined();
      await before.stop();

      reachable = false;
      const after = display();
      await after.start();
      await settle();
      expect(after.diagnostics().offline).toBe(true);
      expect(after.diagnostics().renderedSelectionId).toBeUndefined();
      expect(root.dataset.slate).toBe("false");
      await after.stop();
    });

    it("goes black without a network too, once its timeline is over", async () => {
      await play();
      const { activeTimelineId } = await service.snapshot(groupId);
      await store.updateTimeline(activeTimelineId ?? "", {
        eligibleUntil: new Date(clock + SLIDE_MS),
      });
      const controller = display();
      await controller.start();
      await settle();

      reachable = false;
      clock += 1000;
      await look();
      expect(controller.diagnostics().renderedSelectionId).toBeDefined();
      clock += SLIDE_MS;
      await look();

      expect(controller.diagnostics().renderedSelectionId).toBeUndefined();
      expect(root.dataset.slate).toBe("false");
      await controller.stop();
    });

    it("leaves the wall without a network too, at the end of its slide", async () => {
      await play();
      const controller = display();
      await controller.start();
      await settle();
      await takeDown("welcome");
      await look();

      reachable = false;
      clock += 1000;
      await look();
      expect(controller.diagnostics().offline).toBe(true);
      expect(controller.diagnostics().renderedSelectionId).toBeDefined();

      clock += SLIDE_MS;
      await look();
      expect(controller.diagnostics().renderedSelectionId).toBeUndefined();
      expect(root.dataset.slate).toBe("false");
      await controller.stop();
    });

    it("leaves the wall without a network too, when another timeline was to follow it", async () => {
      await play();
      const next = await createTimeline({ name: "Evening", newId, store });
      await service.activate(groupId, next.timeline.id, "next-boundary");
      const controller = display();
      await controller.start();
      await settle();
      await takeDown("welcome");
      await look();

      reachable = false;
      clock += 1000;
      await look();
      expect(controller.diagnostics().renderedSelectionId).toBeDefined();

      clock += SLIDE_MS;
      await look();
      expect(controller.diagnostics().offline).toBe(true);
      expect(controller.diagnostics().renderedSelectionId).toBeUndefined();
      await controller.stop();
    });

    it("stays until its own last day when another timeline was to follow it", async () => {
      const lastDay = clock + 3 * SLIDE_MS;
      announcements.setItems([{ ...WELCOME, availableUntil: new Date(lastDay).toISOString() }]);
      await play();
      const next = await createTimeline({ name: "Evening", newId, store });
      await service.activate(groupId, next.timeline.id, "next-boundary");
      const controller = display();
      await controller.start();
      await settle();

      // Nobody can say what follows, so a good slide stays past its end, and not past its last day.
      reachable = false;
      clock += SLIDE_MS + 1000;
      await look();
      expect(controller.diagnostics().offline).toBe(true);
      expect(controller.diagnostics().renderedSelectionId).toBeDefined();
      // It comes back for that by itself, and not only when the network is tried again.
      expect(waits).toContain(lastDay - clock);

      clock = lastDay;
      await look();
      expect(controller.diagnostics().renderedSelectionId).toBeUndefined();
      await controller.stop();
    });

    it("never waits longer than a browser's timer can", async () => {
      const inTwoMonths = new Date(clock + 60 * 24 * 60 * 60 * 1000);
      announcements.setItems([{ ...WELCOME, availableUntil: inTwoMonths.toISOString() }]);
      await play();
      const next = await createTimeline({ name: "Evening", newId, store });
      await service.activate(groupId, next.timeline.id, "next-boundary");
      const controller = display();
      await controller.start();
      await settle();

      reachable = false;
      clock += SLIDE_MS + 1000;
      await look();

      expect(controller.diagnostics().offline).toBe(true);
      expect(Math.max(...waits)).toBeLessThan(2 ** 31);
      await controller.stop();
    });

    it("does not come back with a restart, if it was taken down after its slide had ended", async () => {
      await play();
      const before = display();
      await before.start();
      await settle();
      // Its module fails, so the frame stays up. Only then is it taken down.
      // Its one slot is asked twice in a round.
      announcements.failNext(2);
      await nextSlide();
      await look();
      expect(before.diagnostics().renderedSelectionId).toBeDefined();
      await takeDown("welcome");
      await look();
      expect(before.diagnostics().renderedSelectionId).toBeUndefined();
      await before.stop();

      reachable = false;
      const after = display();
      await after.start();
      await settle();
      expect(after.diagnostics().renderedSelectionId).toBeUndefined();
      await after.stop();
    });
  });
});
