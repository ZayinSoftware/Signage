// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest";
import { resolveOffline, snapshotFrom } from "../../src/browser/offline.js";
import { createMemoryMediaCache, createMemoryStore } from "../../src/browser/storage.js";
import { createDisplayController } from "../../src/display/controller.js";
import { buildDisplayChannelState } from "../../src/server/display/state.js";
import {
  createPlaybackService,
  type PlaybackSnapshot,
  type SignagePlaybackService,
} from "../../src/server/playback/service.js";
import {
  createProviderRegistry,
  type SignageProviderRegistry,
} from "../../src/server/providers/registry.js";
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

  /** Plays the announcements in rotation, from as many slots as asked. */
  async function play(slots = 1): Promise<void> {
    const { timeline } = await createTimeline({ name: "Lobby", newId, store });
    const timelineId = timeline.id;
    const { sources } = await addProviderSource({
      label: "Announcements",
      newId,
      providerId: ANNOUNCEMENTS,
      sourceId: "active-slides",
      store,
      timelineId,
    });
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
      const welcome = { id: "welcome", label: "", payload: { headline: HEADLINES.welcome } };
      const giving = { id: "giving", label: "", payload: { headline: HEADLINES.giving } };
      announcements.setItems([giving]);
      await service.invalidate({ providerId: ANNOUNCEMENTS });
      expect(await headlinesOffline()).toEqual(new Set([HEADLINES.giving]));

      // Told again with nothing new to say, it wakes nobody.
      published = [];
      clock += 1000;
      await service.invalidate({ providerId: ANNOUNCEMENTS });
      expect(published).toEqual([]);

      announcements.setItems([welcome, giving]);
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
  });

  describe("when nothing follows it", () => {
    const onlyItem = { id: "welcome", label: "", payload: { headline: HEADLINES.welcome } };
    let root: HTMLElement;
    let local: ReturnType<typeof createMemoryStore>;
    let reachable: boolean;
    let due: (() => void) | undefined;

    beforeEach(() => {
      announcements.setItems([onlyItem]);
      root = document.createElement("div");
      local = createMemoryStore();
      reachable = true;
      due = undefined;
    });

    /** A real display, answered by the real server for as long as that is reachable. */
    function display() {
      const host = createFakeHost({
        contributions: [
          {
            capability: "signage.slide-renderer",
            id: "fixture.announcements.slide",
            version: "1.0.0",
          },
        ],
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
        context: host.context,
        media: createMemoryMediaCache(),
        newViewerKey: () => "viewer-fixed-key-0001",
        now: () => clock,
        root,
        // The last timer armed is the one that matters: the next fetch, or the next look offline.
        setTimer: (handler) => {
          due = handler;
          return handler;
        },
        store: local,
      });
    }

    async function look(): Promise<void> {
      due?.();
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
        { ...onlyItem, availableUntil: new Date(clock + SLIDE_MS - 1000).toISOString() },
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
      await look();
      expect(controller.diagnostics().renderedSelectionId).toBeUndefined();
      expect(root.dataset.slate).toBe("false");
      await controller.stop();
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
