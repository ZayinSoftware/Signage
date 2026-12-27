// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest";
import {
  createBrowserMediaCache,
  createMemoryMediaCache,
  createMemoryStore,
} from "../../src/browser/storage.js";
import {
  createDisplayController,
  type DisplayChannelStateView,
  type DisplayController,
} from "../../src/display/controller.js";
import type { DisplayPlayback, ViewerSessionResponse } from "../../src/shared/display-protocol.js";
import { createFakeHost, jsonResponse } from "./support/fake-host.js";

/**
 * The display, driven end to end against a host: register, fetch state, render, report.
 *
 * Every collaborator is injected, so what these prove is the display's own decisions — which frame
 * it keeps when something fails, what it caches and under what key, what it tells the server, and
 * what it never puts on a wall.
 */

const NATIVE_SCENE = {
  backgroundColor: "#000000",
  backgroundImage: false,
  backgroundMode: "none" as const,
  blurPixels: 0,
  darkenOpacity: 0,
  fit: "fill" as const,
  shadow: false,
};

function nativeSelection(id: string, itemRevision = "rev-1") {
  return {
    availableUntilMs: null as number | null,
    deadlineAtMs: 5000,
    durationMs: 5000,
    id,
    itemId: `image-${id}`,
    itemRevision,
    media: {
      display: {
        expiresAtMs: 900_000,
        height: 1080,
        url: `https://cdn.invalid/${id}?sig=a`,
        width: 1920,
      },
      thumbnail: {
        expiresAtMs: 900_000,
        height: 270,
        url: `https://cdn.invalid/${id}-t?sig=a`,
        width: 480,
      },
    },
    payload: { kind: "native-image" },
    presentation: null,
    providerId: "signage.native-images",
    renderer: { kind: "native-image" as const },
    revision: 1,
    scene: NATIVE_SCENE,
    slotId: "slot-1",
    stale: false,
    startedAtMs: 0,
    withdrawn: false,
  };
}

function contributionSelection(id: string, revision = 1) {
  return {
    availableUntilMs: null,
    deadlineAtMs: 5000,
    durationMs: 5000,
    id,
    itemId: "advent",
    itemRevision: String(revision),
    payload: { headline: revision === 1 ? "Sunday, 5pm" : "Cancelled" },
    presentation: null,
    providerId: "fixture.announcements",
    renderer: {
      contributionId: "fixture.announcements.slide",
      contributionVersion: "1.0.0",
      kind: "contribution" as const,
    },
    revision,
    slotId: "slot-1",
    stale: false,
    startedAtMs: 0,
    withdrawn: false,
  };
}

function state(overrides: Partial<DisplayChannelStateView> = {}): DisplayChannelStateView {
  // `??` would fall through on an explicit `null`, which is exactly the case these tests care about.
  const current = "current" in overrides ? overrides.current : nativeSelection("sel-1");
  return {
    channel: { groupId: "group-1", id: "chan-1", key: "default" },
    crossfadeMs: 0,
    current,
    playback: {
      activeTimelineId: "timeline-1" as string | null,
      blackout: false,
      currentSelectionId: current?.id ?? null,
      currentSlotId: current?.slotId ?? null,
      deadlineAtMs: 5000 as number | null,
      emptyBecause: null as DisplayPlayback["emptyBecause"],
      pendingTimelineId: null as string | null,
      remainingMs: 5000 as number | null,
      revision: 3,
      selectionRevision: current?.revision ?? null,
      startedAtMs: 0 as number | null,
      transport: "playing",
      ...overrides.playback,
    },
    selections: overrides.selections ?? (current ? [current] : []),
    serverNowMs: 1000,
    staticHold: overrides.staticHold ?? null,
    timeline: overrides.timeline ?? null,
    ...(overrides.channel ? { channel: overrides.channel } : {}),
  };
}

const TIMELINE = {
  eligibleFromMs: null,
  eligibleUntilMs: null,
  id: "timeline-1",
  revision: 1,
  slots: [
    {
      eligibleFromMs: null,
      eligibleUntilMs: null,
      enabled: true,
      estimatedDurationMs: 5000,
      id: "slot-1",
      position: 0,
    },
  ],
};

/** Nothing is current, and why. */
function empty(emptyBecause: DisplayPlayback["emptyBecause"]): DisplayChannelStateView {
  const base = state({ current: null, selections: [] });
  return { ...base, playback: { ...base.playback, emptyBecause } };
}

/** Typed as the shared protocol message, so a stub cannot drift from what the server sends. */
const SESSION: ViewerSessionResponse = {
  channelId: "chan-1",
  channelKey: "default",
  groupId: "group-1",
  heartbeatIntervalMs: 12_000,
  viewerId: "11111111-1111-4111-8111-111111111111",
  viewerName: "Foyer",
};

describe("display controller", () => {
  let root: HTMLElement;

  beforeEach(() => {
    root = document.createElement("div");
    document.body.append(root);
  });

  async function settle(): Promise<void> {
    for (let index = 0; index < 10; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  function build(options: {
    readonly host: ReturnType<typeof createFakeHost>;
    readonly media?: ReturnType<typeof createMemoryMediaCache>;
    readonly store?: ReturnType<typeof createMemoryStore>;
    readonly telemetry?: boolean;
  }): DisplayController {
    return createDisplayController({
      context: options.host.context,
      decodeImage: () => Promise.resolve(),
      media: options.media ?? createMemoryMediaCache(),
      newViewerKey: () => "viewer-fixed-key-0001",
      root,
      // No real timers: the refresh schedule is exercised by calling `apply` directly.
      setTimer: () => undefined,
      store: options.store ?? createMemoryStore(),
      ...(options.telemetry === undefined ? {} : { telemetry: options.telemetry }),
    });
  }

  it("registers with a persistent identity and keeps it across restarts", async () => {
    const store = createMemoryStore();
    const keys: unknown[] = [];
    const host = createFakeHost({
      permissions: ["signage.display.view"],
      routes: [
        {
          method: "POST",
          path: "viewers/session",
          respond: ({ init }) => {
            keys.push(JSON.parse(String(init?.body)));
            return jsonResponse(SESSION);
          },
        },
        {
          method: "GET",
          path: /^(viewers\/[^/]+|channels\/chan-1)\/display-state$/u,
          respond: () => jsonResponse(state()),
        },
        { method: "POST", path: /^viewers\/.*\/heartbeat$/u, respond: () => jsonResponse({}) },
      ],
    });

    const first = build({ host, store });
    await first.start();
    await settle();
    await first.stop();

    const second = build({ host, store });
    await second.start();
    await settle();
    await second.stop();

    // The same key both times: a television that reboots is the same screen, not a new one.
    expect(keys).toEqual([
      { viewerKey: "viewer-fixed-key-0001" },
      { viewerKey: "viewer-fixed-key-0001" },
    ]);
  });

  it("renders the server's current selection and reports what it is showing", async () => {
    const host = createFakeHost({
      permissions: ["signage.display.view"],
      routes: [
        { method: "POST", path: "viewers/session", respond: () => jsonResponse(SESSION) },
        {
          method: "GET",
          path: /^(viewers\/[^/]+|channels\/chan-1)\/display-state$/u,
          respond: () => jsonResponse(state()),
        },
        { method: "POST", path: /^viewers\/.*\/heartbeat$/u, respond: () => jsonResponse({}) },
      ],
    });
    const controller = build({ host });

    await controller.start();
    await settle();

    const diagnostics = controller.diagnostics();
    expect(diagnostics.renderedSelectionId).toBe("sel-1");
    expect(diagnostics.slate).toBe(false);
    expect(root.querySelectorAll(".signage-layer")).toHaveLength(2);
    await controller.stop();
  });

  it("caches image bytes under a stable key, so a freshly signed URL finds them again", async () => {
    const media = createMemoryMediaCache();
    const stored: string[] = [];
    const wrapped = {
      ...media,
      store: (key: string, url: string) => {
        stored.push(key);
        return media.store(key, url);
      },
    };
    const host = createFakeHost({ permissions: [], routes: [] });
    const controller = build({ host, media: wrapped, telemetry: false });
    await controller.start();

    await controller.apply(state());
    // The same bytes, a new signature — exactly what the next refresh carries.
    const resigned = nativeSelection("sel-1");
    Object.assign(resigned.media.display, { url: "https://cdn.invalid/sel-1?sig=b" });
    await controller.apply(state({ current: resigned }));
    await settle();

    // One store, because the key is built from provider, item, and item revision — never from the
    // URL, which changes every time.
    expect(stored).toEqual(["signage-media/signage.native-images/image-sel-1/rev-1/display"]);
    await controller.stop();
  });

  it("keeps the bytes of a held image, which is no timeline's selection", async () => {
    const media = createMemoryMediaCache();
    const stored: string[] = [];
    const wrapped = {
      ...media,
      store: (key: string, url: string) => {
        stored.push(key);
        return media.store(key, url);
      },
    };
    const host = createFakeHost({ permissions: [], routes: [] });
    const controller = build({ host, media: wrapped, telemetry: false });
    await controller.start();
    const held = { ...nativeSelection("held"), slotId: null };

    await controller.apply(state({ staticHold: held }));
    await settle();
    await controller.apply(state({ staticHold: held }));
    await settle();

    // Fetched once, and still here for a restart with no network.
    const key = "signage-media/signage.native-images/image-held/rev-1/display";
    expect(stored.filter((candidate) => candidate === key)).toHaveLength(1);
    expect(await media.find(key)).toBe("https://cdn.invalid/held?sig=a");
    await controller.stop();
  });

  it("updates a mounted renderer in place when only the payload changed", async () => {
    const mounts: unknown[] = [];
    const updates: unknown[] = [];
    const host = createFakeHost({
      contributions: [
        {
          capability: "signage.slide-renderer",
          id: "fixture.announcements.slide",
          version: "1.0.0",
        },
      ],
      mount: (options) => {
        mounts.push(options.contributionId);
        return {
          contributionId: options.contributionId,
          mounted: true,
          unmount: () => Promise.resolve(),
          update: (input) => {
            updates.push(input);
            return Promise.resolve();
          },
          version: "1.0.0",
        };
      },
      permissions: [],
      routes: [],
    });
    const controller = build({ host, telemetry: false });
    await controller.start();

    await controller.apply(state({ current: contributionSelection("sel-1", 1) }));
    await controller.apply(state({ current: contributionSelection("sel-1", 2) }));
    await settle();

    // One mount, one update: a cancelled event changes the slide without restarting its slot.
    expect(mounts).toEqual(["fixture.announcements.slide"]);
    expect(updates).toHaveLength(1);
    await controller.stop();
  });

  describe("another module's pictures", () => {
    type RendererInput = {
      readonly generation: string;
      readonly pictures: Readonly<Record<string, { readonly url: string }>>;
    };

    function poster(url?: string, revision = "sha-1") {
      return { height: 630, key: "poster", revision, width: 1200, ...(url ? { url } : {}) };
    }

    function withPictures(id: string, pictures: readonly ReturnType<typeof poster>[]) {
      return { ...contributionSelection(id), pictures };
    }

    /** A host whose one renderer remembers every input it was given, and a media cache that hands out
     * a local address for what it holds, as a real one does. */
    function setup() {
      const inputs: RendererInput[] = [];
      const stores: string[] = [];
      const held = new Map<string, string>();
      const waiting = new Map<string, Promise<void>>();
      const host = createFakeHost({
        contributions: [
          {
            capability: "signage.slide-renderer",
            id: "fixture.announcements.slide",
            version: "1.0.0",
          },
        ],
        mount: (options) => {
          inputs.push(options.input as RendererInput);
          return {
            contributionId: options.contributionId,
            mounted: true,
            unmount: () => Promise.resolve(),
            update: (input) => {
              inputs.push(input as RendererInput);
              return Promise.resolve();
            },
            version: "1.0.0",
          };
        },
        permissions: [],
        routes: [],
      });
      const media: ReturnType<typeof createMemoryMediaCache> = {
        count: () => Promise.resolve(held.size),
        find: (key) => Promise.resolve(held.get(key)),
        prune: (keep) => {
          for (const key of [...held.keys()].filter((candidate) => !keep.includes(candidate))) {
            held.delete(key);
          }
          return Promise.resolve();
        },
        release: () => undefined,
        store: async (key, url) => {
          stores.push(url);
          await waiting.get(url);
          if (url.includes("unreachable")) {
            throw new Error("the bytes did not arrive");
          }
          held.set(key, `blob:${key}`);
          return held.get(key);
        },
      };
      return { held, host, inputs, media, stores, waiting };
    }

    const POSTER_KEY = "signage-media/fixture.announcements/poster/sha-1/picture";
    const NEXT_POSTER_KEY = "signage-media/fixture.announcements/poster/sha-2/picture";

    /** A controller whose wait for slow pictures ends when the test says so. */
    function buildWaiting(options: {
      readonly host: ReturnType<typeof createFakeHost>;
      readonly media: ReturnType<typeof createMemoryMediaCache>;
      readonly store?: ReturnType<typeof createMemoryStore>;
    }) {
      const waits = new Set<() => void>();
      const controller = createDisplayController({
        clearTimer: (handle) => waits.delete(handle as () => void),
        context: options.host.context,
        media: options.media,
        root,
        setTimer: (handler, delayMs) => {
          if (delayMs === 3000) {
            waits.add(handler);
          }
          return handler;
        },
        store: options.store ?? createMemoryStore(),
        telemetry: false,
      });
      return {
        controller,
        /** Every slide and every prefetch that is waiting goes on without what has not arrived. */
        async giveUp(): Promise<void> {
          for (const handler of [...waits]) {
            waits.delete(handler);
            handler();
          }
          await settle();
        },
      };
    }

    /** Holds the download from `url` back until the returned function is called. */
    function holdBack(waiting: Map<string, Promise<void>>, url: string): () => Promise<void> {
      let arrive: () => void = () => undefined;
      waiting.set(
        url,
        new Promise((resolve) => {
          arrive = resolve;
        }),
      );
      return async () => {
        arrive();
        await settle();
      };
    }

    it("draws a slide from its own copy, fetched once whatever address comes next", async () => {
      const { host, inputs, media, stores } = setup();
      const controller = build({ host, media, telemetry: false });
      await controller.start();

      const first = withPictures("sel-1", [poster("https://cdn.invalid/poster?sig=a")]);
      await controller.apply(state({ current: first }));
      const again = withPictures("sel-1", [poster("https://cdn.invalid/poster?sig=b")]);
      await controller.apply(state({ current: again }));
      await settle();

      expect(stores).toEqual(["https://cdn.invalid/poster?sig=a"]);
      expect(inputs.at(-1)?.pictures).toEqual({
        poster: { height: 630, url: `blob:${POSTER_KEY}`, width: 1200 },
      });
      // The same slide with a new address is no change to its renderer.
      expect(new Set(inputs.map(({ generation }) => generation)).size).toBe(1);
      await controller.stop();
    });

    it("fetches the pictures of what comes next, and lets go of ones no slide uses", async () => {
      const { held, host, media } = setup();
      const controller = build({ host, media, telemetry: false });
      await controller.start();

      const current = withPictures("sel-1", [poster("https://cdn.invalid/poster?sig=a")]);
      const next = withPictures("sel-2", [poster("https://cdn.invalid/poster?sig=b", "sha-2")]);
      await controller.apply(state({ current, selections: [next, current] }));
      await settle();
      expect([...held.keys()].sort()).toEqual([POSTER_KEY, NEXT_POSTER_KEY]);

      await controller.apply(state({ current: next, selections: [next] }));
      await settle();
      expect([...held.keys()]).toEqual([NEXT_POSTER_KEY]);
      await controller.stop();
    });

    it("shows the slide without a picture it cannot get, and adds it when it can", async () => {
      const { host, inputs, media } = setup();
      const controller = build({ host, media, telemetry: false });
      await controller.start();

      for (const url of [undefined, "https://cdn.invalid/unreachable", "https://cdn.invalid/ok"]) {
        await controller.apply(state({ current: withPictures("sel-1", [poster(url)]) }));
        await settle();
      }

      expect(controller.diagnostics().renderedSelectionId).toBe("sel-1");
      expect(controller.diagnostics().unusableSelectionIds).toEqual([]);
      expect(inputs.map(({ pictures }) => Object.keys(pictures))).toEqual([[], [], ["poster"]]);
      expect(inputs[1]?.generation).toBe(inputs[0]?.generation);
      expect(inputs[2]?.generation).not.toBe(inputs[0]?.generation);
      await controller.stop();
    });

    it("does not hold a slide back for a picture that takes too long", async () => {
      const { held, host, inputs, media, waiting } = setup();
      const { controller, giveUp } = buildWaiting({ host, media });
      await controller.start();
      const arrive = holdBack(waiting, "https://cdn.invalid/slow");
      const current = withPictures("sel-1", [
        { ...poster("https://cdn.invalid/quick"), key: "logo" },
        poster("https://cdn.invalid/slow"),
      ]);

      const applied = controller.apply(state({ current }));
      await settle();
      expect(inputs).toHaveLength(0);
      await giveUp();
      await applied;

      // Shown with what had arrived. The slow one is kept when it comes, and the next state has it.
      expect(inputs.map(({ pictures }) => Object.keys(pictures))).toEqual([["logo"]]);
      await arrive();
      expect(held.has(POSTER_KEY)).toBe(true);
      await controller.apply(state({ current }));
      expect(Object.keys(inputs.at(-1)?.pictures ?? {}).sort()).toEqual(["logo", "poster"]);
      await controller.stop();
    });

    it("fetches a slow picture once, and never takes back the address it drew it from", async () => {
      const realCreate = URL.createObjectURL;
      const realRevoke = URL.revokeObjectURL;
      const live = new Set<string>();
      let made = 0;
      URL.createObjectURL = () => {
        made += 1;
        live.add(`blob:display/${made}`);
        return `blob:display/${made}`;
      };
      URL.revokeObjectURL = (url: string) => {
        live.delete(url);
      };
      try {
        const { host, inputs } = setup();
        const answers: (() => void)[] = [];
        const fetched: string[] = [];
        // The real cache, as a display on a plain-http address has it.
        const media = createBrowserMediaCache({
          fetch: (url: string) => {
            fetched.push(url);
            return new Promise<Response>((resolve) => {
              answers.push(() => resolve(new Response(new Uint8Array([1, 2, 3]))));
            });
          },
        } as unknown as typeof globalThis);
        const { controller, giveUp } = buildWaiting({ host, media });
        await controller.start();
        const signed = (signature: string) =>
          state({
            current: withPictures("sel-1", [poster(`https://cdn.invalid/slow?sig=${signature}`)]),
          });

        // Shown without the picture, which is still on its way when its own prefetch asks for it...
        const first = controller.apply(signed("a"));
        await settle();
        await giveUp();
        await first;
        // ...and when the next state does, with an address of its own.
        const second = controller.apply(signed("b"));
        await settle();
        for (const answer of answers) {
          answer();
          await settle();
        }
        await second;
        const drawnFrom = inputs.at(-1)?.pictures.poster?.url;

        expect(fetched).toEqual(["https://cdn.invalid/slow?sig=a"]);
        expect(drawnFrom).toMatch(/^blob:/u);
        expect([...live]).toEqual([drawnFrom]);
        await controller.stop();
      } finally {
        URL.createObjectURL = realCreate;
        URL.revokeObjectURL = realRevoke;
      }
    });

    it("tries a picture again with the next address when its download failed", async () => {
      const { held, host, media, stores } = setup();
      const controller = build({ host, media, telemetry: false });
      await controller.start();

      await controller.apply(
        state({ current: withPictures("sel-1", [poster("https://cdn.invalid/unreachable")]) }),
      );
      await settle();
      expect(held.size).toBe(0);
      await controller.apply(
        state({ current: withPictures("sel-1", [poster("https://cdn.invalid/ok")]) }),
      );
      await settle();

      expect(stores.at(-1)).toBe("https://cdn.invalid/ok");
      expect(held.has(POSTER_KEY)).toBe(true);
      await controller.stop();
    });

    it("lets an older state's slow prefetch take nothing from a newer one", async () => {
      const { held, host, inputs, media, stores, waiting } = setup();
      const store = createMemoryStore();
      const { controller, giveUp } = buildWaiting({ host, media, store });
      await controller.start();
      const arrive = holdBack(waiting, "https://cdn.invalid/slow");
      const shown = withPictures("sel-1", []);
      const upNext = withPictures("sel-2", [poster("https://cdn.invalid/slow")]);
      const later = withPictures("sel-0", [poster("https://cdn.invalid/later", "sha-3")]);
      const newer = withPictures("sel-3", [poster("https://cdn.invalid/newer", "sha-2")]);

      // The older state is up, and its prefetch is waiting for the picture of what comes next.
      await controller.apply(state({ current: shown, selections: [upNext, shown, later] }));
      await settle();
      // A newer state with nothing in common comes up, and everything it needs is here.
      await controller.apply(state({ current: newer, timeline: TIMELINE }));
      await settle();
      expect([...held.keys()]).toEqual([NEXT_POSTER_KEY]);

      // The older prefetch stops waiting, and later its picture arrives after all.
      await giveUp();
      expect([...held.keys()]).toEqual([NEXT_POSTER_KEY]);
      await arrive();
      expect([...held.keys()]).toEqual([NEXT_POSTER_KEY]);
      // What the older state had yet to ask for is not fetched for nothing.
      expect(stores).toEqual(["https://cdn.invalid/slow", "https://cdn.invalid/newer"]);
      await controller.stop();

      // Restarted with no network, the newest slide still has its picture.
      const after = build({ host, media, store });
      await after.start();
      await settle();
      expect(after.diagnostics().renderedSelectionId).toBe("sel-3");
      expect(inputs.at(-1)?.pictures.poster?.url).toBe(`blob:${NEXT_POSTER_KEY}`);
      await after.stop();
    });

    it("keeps what a newer state is still fetching when the older one's removal runs", async () => {
      const { held, host, media, waiting } = setup();
      const { controller, giveUp } = buildWaiting({ host, media });
      await controller.start();
      const arriveOlder = holdBack(waiting, "https://cdn.invalid/slow");
      const arriveNewer = holdBack(waiting, "https://cdn.invalid/newer-slow");
      const older = withPictures("sel-1", []);
      const olderNext = withPictures("sel-2", [poster("https://cdn.invalid/slow")]);
      const newer = withPictures("sel-3", [
        { ...poster("https://cdn.invalid/newer-quick"), key: "logo" },
        poster("https://cdn.invalid/newer-slow", "sha-2"),
      ]);

      await controller.apply(state({ current: older, selections: [olderNext, older] }));
      await settle();
      // The newer state has one of its two pictures when the older prefetch comes to its end.
      const applied = controller.apply(state({ current: newer }));
      await settle();
      await arriveOlder();
      const logo = "signage-media/fixture.announcements/logo/sha-1/picture";
      expect([...held.keys()].sort()).toEqual([logo, POSTER_KEY]);
      await arriveNewer();
      await applied;
      await giveUp();

      expect([...held.keys()].sort()).toEqual([logo, NEXT_POSTER_KEY]);
      await controller.stop();
    });

    /** A media cache that decides what goes at once and takes a while to do it, as Cache Storage does. */
    function slowToRemove(media: ReturnType<typeof createMemoryMediaCache>) {
      let finish: () => void = () => undefined;
      return {
        async finishRemoval(): Promise<void> {
          finish();
          await settle();
        },
        media: {
          ...media,
          prune: async (keep: readonly string[]) => {
            await new Promise<void>((resolve) => {
              finish = resolve;
            });
            await media.prune(keep);
          },
        },
      };
    }

    it("waits for a removal that is under way before it looks for a picture", async () => {
      const { held, host, inputs, media } = setup();
      const slow = slowToRemove(media);
      const { controller } = buildWaiting({ host, media: slow.media });
      await controller.start();
      const withPoster = withPictures("sel-1", [poster("https://cdn.invalid/poster")]);

      await controller.apply(state({ current: withPoster }));
      await settle();
      await slow.finishRemoval();
      // The slide goes, and comes back while its picture is being removed.
      await controller.apply(state({ current: withPictures("sel-2", []) }));
      await settle();
      const back = controller.apply(state({ current: withPoster }));
      await settle();
      await slow.finishRemoval();
      await back;
      await settle();

      expect(inputs.at(-1)?.pictures.poster?.url).toBe(`blob:${POSTER_KEY}`);
      expect(held.has(POSTER_KEY)).toBe(true);
      await controller.stop();
    });

    it("does not remove a picture that arrives during a removal and is wanted again", async () => {
      const { held, host, inputs, media, stores, waiting } = setup();
      const slow = slowToRemove(media);
      const { controller, giveUp } = buildWaiting({ host, media: slow.media });
      await controller.start();
      const arrive = holdBack(waiting, "https://cdn.invalid/slow");
      const withPoster = withPictures("sel-1", [poster("https://cdn.invalid/slow")]);

      const first = controller.apply(state({ current: withPoster }));
      await settle();
      await giveUp();
      await first;
      await giveUp();
      await slow.finishRemoval();
      // The slide goes, and the removal begins while its picture is still on its way.
      await controller.apply(state({ current: withPictures("sel-2", []) }));
      await settle();
      const back = controller.apply(state({ current: withPoster }));
      await settle();
      await arrive();
      await back;
      await slow.finishRemoval();

      expect(inputs.at(-1)?.pictures.poster?.url).toBe(`blob:${POSTER_KEY}`);
      expect(held.has(POSTER_KEY)).toBe(true);
      expect(stores).toHaveLength(1);
      await controller.stop();
    });

    it("never puts a slide whose picture was slow over the one that came after it", async () => {
      const { host, inputs, media, waiting } = setup();
      const store = createMemoryStore();
      const controller = build({ host, media, store, telemetry: false });
      await controller.start();
      let arrive: () => void = () => undefined;
      waiting.set(
        "https://cdn.invalid/slow",
        new Promise((resolve) => {
          arrive = resolve;
        }),
      );

      const slow = withPictures("sel-1", [poster("https://cdn.invalid/slow")]);
      const older = controller.apply(state({ current: slow }));
      await settle();
      await controller.apply(state({ current: withPictures("sel-2", []) }));
      arrive();
      await older;
      await settle();

      expect(controller.diagnostics().renderedSelectionId).toBe("sel-2");
      expect(inputs).toHaveLength(1);
      // Nor does the older state become what this screen would resume from.
      expect(await store.read("last-known-good")).toMatchObject({
        playback: { currentSelectionId: "sel-2" },
      });
      await controller.stop();
    });

    it("keeps drawing them after a restart with no network", async () => {
      const { host, inputs, media, stores } = setup();
      const store = createMemoryStore();
      const before = build({ host, media, store, telemetry: false });
      await before.start();
      const current = withPictures("sel-1", [poster("https://cdn.invalid/poster?sig=a")]);
      await before.apply(state({ current, timeline: TIMELINE }));
      await settle();
      await before.stop();

      // The host answers nothing: no session, no state. All there is, is what this screen kept.
      const after = build({ host, media, store });
      await after.start();
      await settle();

      expect(after.diagnostics().renderedSelectionId).toBe("sel-1");
      expect(inputs.at(-1)?.pictures.poster?.url).toBe(`blob:${POSTER_KEY}`);
      expect(inputs).toHaveLength(2);
      expect(stores).toHaveLength(1);
      await after.stop();
    });
  });

  it("keeps the last good frame and records a code when a renderer is not published", async () => {
    const host = createFakeHost({ contributions: [], permissions: [], routes: [] });
    const controller = build({ host, telemetry: false });
    await controller.start();

    await controller.apply(state());
    const good = controller.diagnostics().renderedSelectionId;
    await controller.apply(state({ current: contributionSelection("sel-2", 1) }));
    await settle();

    const diagnostics = controller.diagnostics();
    // Nothing changed on screen, and the reason is a bounded code — never a message on a wall.
    expect(diagnostics.renderedSelectionId).toBe(good);
    expect(diagnostics.lastError?.code).toBe("SLIDE_UNRENDERABLE");
    expect(diagnostics.unusableSelectionIds).toEqual(["sel-2"]);
    await controller.stop();
  });

  it("does not retry a selection it already knows it cannot render", async () => {
    let mountAttempts = 0;
    const host = createFakeHost({
      contributions: [
        {
          capability: "signage.slide-renderer",
          id: "fixture.announcements.slide",
          version: "1.0.0",
        },
      ],
      mount: () => {
        mountAttempts += 1;
        return Promise.reject(new Error("renderer exploded"));
      },
      permissions: [],
      routes: [],
    });
    const controller = build({ host, telemetry: false });
    await controller.start();

    await controller.apply(state({ current: contributionSelection("sel-2", 1) }));
    await controller.apply(state({ current: contributionSelection("sel-2", 1) }));
    await controller.apply(state({ current: contributionSelection("sel-2", 1) }));
    await settle();

    // One attempt. A broken item never becomes a tight retry loop on an unattended screen.
    expect(mountAttempts).toBe(1);
    await controller.stop();
  });

  it("shows the slate only when content failed, and never over a good frame", async () => {
    const host = createFakeHost({ permissions: [], routes: [] });
    const controller = build({ host, telemetry: false });
    await controller.start();

    await controller.apply(empty("content-failed"));
    await settle();
    expect(root.dataset.slate).toBe("true");
    expect(controller.diagnostics().slate).toBe(true);

    await controller.apply(state());
    await settle();
    expect(root.dataset.slate).toBe("false");

    // It fails again — but a good frame is up, so the wall keeps it rather than flashing the slate
    // at a congregation.
    await controller.apply(empty("content-failed"));
    await settle();
    expect(root.dataset.slate).toBe("false");
    expect(controller.diagnostics().renderedSelectionId).toBe("sel-1");
    await controller.stop();
  });

  it("goes black when there is nothing to show, whatever was up before", async () => {
    const host = createFakeHost({ permissions: [], routes: [] });
    const controller = build({ host, telemetry: false });
    await controller.start();

    // From a slide, and from the slate.
    for (const before of [state(), empty("content-failed")]) {
      await controller.apply(before);
      await settle();
      await controller.apply(empty("nothing-now"));
      await settle();
      expect(root.dataset.slate).toBe("false");
      expect(controller.diagnostics().renderedKey).toBeUndefined();
      expect(root.querySelector("img.signage-layer__foreground[src]")).toBeNull();
    }

    await controller.apply(state());
    await settle();
    expect(controller.diagnostics().renderedSelectionId).toBe("sel-1");
    await controller.stop();
  });

  it("keeps its slide while a new timeline is still being asked", async () => {
    const host = createFakeHost({ permissions: [], routes: [] });
    const controller = build({ host, telemetry: false });
    await controller.start();
    await controller.apply(state());
    await settle();

    await controller.apply(empty(null));
    await settle();

    expect(controller.diagnostics().renderedSelectionId).toBe("sel-1");

    // And from a black wall it stays black, without bars in between.
    await controller.apply(empty("nothing-now"));
    await controller.apply(empty(null));
    await settle();
    expect(root.dataset.slate).toBe("false");
    await controller.stop();
  });

  it("shows the slate when the only slide can't be drawn here", async () => {
    // No renderer is published for it, so this screen has nothing to draw it with.
    const host = createFakeHost({ contributions: [], permissions: [], routes: [] });
    const controller = build({ host, telemetry: false });
    await controller.start();

    await controller.apply(state({ current: contributionSelection("sel-2", 1) }));
    await settle();
    expect(root.dataset.slate).toBe("true");

    await controller.apply(state());
    await settle();
    expect(root.dataset.slate).toBe("false");
    await controller.stop();
  });

  it("takes down a slide that is over, when the one that follows can't be drawn here", async () => {
    const host = createFakeHost({ contributions: [], permissions: [], routes: [] });
    const controller = build({ host, telemetry: false });
    await controller.start();
    await controller.apply(state());
    await settle();

    const current = contributionSelection("sel-2", 1);
    const over = { ...nativeSelection("sel-1"), withdrawn: true };
    await controller.apply(state({ current, selections: [current, over] }));
    await settle();

    expect(controller.diagnostics().renderedSelectionId).toBeUndefined();
    expect(root.dataset.slate).toBe("true");
    await controller.stop();
  });

  it("leaves a slide up until its end, when only its new words can't be drawn", async () => {
    const renderer = {
      capability: "signage.slide-renderer",
      id: "fixture.announcements.slide",
      version: "1.0.0",
    };
    const host = createFakeHost({
      contributions: [renderer],
      mount: (options) => ({
        contributionId: options.contributionId,
        mounted: true,
        unmount: () => Promise.resolve(),
        update: () => Promise.reject(new Error("renderer exploded")),
        version: "1.0.0",
      }),
      permissions: [],
      routes: [],
    });
    const controller = build({ host, telemetry: false });
    await controller.start();
    await controller.apply(state({ current: contributionSelection("sel-1", 1) }));

    // Taken down in the middle of its slide.
    const current = { ...contributionSelection("sel-1", 2), withdrawn: true };
    await controller.apply(state({ current }));
    await settle();

    expect(controller.diagnostics().unusableSelectionIds).toEqual(["sel-1"]);
    expect(controller.diagnostics().renderedSelectionId).toBe("sel-1");
    expect(root.dataset.slate).toBe("false");
    await controller.stop();
  });

  it("lets the newest state win while an older one is still taking a slide down", async () => {
    const shown = contributionSelection("sel-1", 1);
    const over = { ...shown, withdrawn: true };
    const undrawable = {
      ...contributionSelection("sel-2", 1),
      renderer: { ...shown.renderer, contributionId: "not.published" },
    };
    const failed = { ...empty("content-failed"), selections: [over] };
    const broken = state({ current: undrawable, selections: [undrawable, over] });
    const black = empty("nothing-now");
    const next = state({ current: nativeSelection("sel-3") });
    for (const [older, newer] of [
      [failed, black],
      [failed, next],
      [broken, black],
      [broken, next],
    ] as const) {
      let unmounted: () => void = () => undefined;
      const store = createMemoryStore();
      const host = createFakeHost({
        contributions: [
          {
            capability: "signage.slide-renderer",
            id: "fixture.announcements.slide",
            version: "1.0.0",
          },
        ],
        mount: (options) => ({
          contributionId: options.contributionId,
          mounted: true,
          unmount: () =>
            new Promise((resolve) => {
              unmounted = resolve;
            }),
          update: () => Promise.resolve(),
          version: "1.0.0",
        }),
        permissions: [],
        routes: [],
      });
      const controller = build({ host, store, telemetry: false });
      await controller.start();
      await controller.apply(state({ current: shown }));

      const taking = controller.apply(older);
      await settle();
      const newest = controller.apply(newer);
      await settle();
      unmounted();
      await Promise.all([taking, newest]);
      await settle();

      expect(root.dataset.slate).toBe("false");
      expect(controller.diagnostics().renderedSelectionId).toBe(newer.current?.id);
      const { currentSelectionId, emptyBecause } = newer.playback;
      expect(await store.read("last-known-good")).toMatchObject({
        playback: { currentSelectionId, emptyBecause },
      });
      await controller.stop();
    }
  });

  describe("when it starts without a network and its slide can't be drawn", () => {
    /** Shows this once with a network, and starts again without one. */
    async function restart(shown: DisplayChannelStateView, host = noAnswers()) {
      const store = createMemoryStore();
      const before = build({ host, store, telemetry: false });
      await before.start();
      await before.apply(shown);
      await settle();
      expect(before.diagnostics().renderedSelectionId).toBe("sel-1");
      await before.stop();
      // The bytes of its picture are gone, too: this screen's storage was cleared.
      root = document.createElement("div");
      const after = build({ host, store, telemetry: false });
      const started = after.start();
      await settle();
      return { after, started };
    }

    /** The server never answers. */
    function noAnswers(
      mount?: NonNullable<Parameters<typeof createFakeHost>[0]>["mount"],
    ): ReturnType<typeof createFakeHost> {
      const renderer = {
        capability: "signage.slide-renderer",
        id: "fixture.announcements.slide",
        version: "1.0.0",
      };
      return createFakeHost({
        contributions: [renderer],
        permissions: [],
        routes: [],
        ...(mount === undefined ? {} : { mount }),
      });
    }

    it.each([
      "playing",
      "paused",
    ])("shows the slate while %s, and the slide once the server is back", async (transport) => {
      const base = state({ timeline: TIMELINE });
      const shown = { ...base, playback: { ...base.playback, transport } };
      const { after, started } = await restart(shown);
      await started;

      expect(after.diagnostics().renderedSelectionId).toBeUndefined();
      expect(root.dataset.slate).toBe("true");

      // The same slide, and its picture can be fetched again.
      await after.apply(shown);
      await settle();
      expect(after.diagnostics().renderedSelectionId).toBe("sel-1");
      expect(root.dataset.slate).toBe("false");
      await after.stop();
    });

    it("shows the slate when its module's renderer fails, unless the server spoke meanwhile", async () => {
      const current = contributionSelection("sel-1", 1);
      for (const serverSpeaks of [false, true]) {
        let mounts = 0;
        let fail: () => void = () => undefined;
        const host = noAnswers((options) => {
          mounts += 1;
          return mounts > 1
            ? new Promise((_resolve, reject) => {
                fail = () => reject(new Error("renderer exploded"));
              })
            : {
                contributionId: options.contributionId,
                mounted: true,
                unmount: () => Promise.resolve(),
                update: () => Promise.resolve(),
                version: "1.0.0",
              };
        });
        const { after, started } = await restart(state({ current, timeline: TIMELINE }), host);
        if (serverSpeaks) {
          await after.apply(empty("nothing-now"));
        }
        fail();
        await started;
        await settle();

        expect(root.dataset.slate).toBe(serverSpeaks ? "false" : "true");
        if (!serverSpeaks) {
          // With a network it gets one more try, and not one for every state.
          for (let count = 0; count < 3; count += 1) {
            const applied = after.apply(state({ current, timeline: TIMELINE }));
            await settle();
            fail();
            await applied;
          }
          expect(mounts).toBe(3);
          expect(root.dataset.slate).toBe("true");
        }
        await after.stop();
      }
    });
  });

  it("covers the output for a blackout while the frame underneath stays prepared", async () => {
    const host = createFakeHost({ permissions: [], routes: [] });
    const controller = build({ host, telemetry: false });
    await controller.start();

    await controller.apply(state());
    await controller.apply(state({ playback: { blackout: true } as never }));
    await settle();

    expect(root.dataset.blackout).toBe("true");
    // The hidden timeline is still what it was: ending the blackout shows this frame, not a slate.
    expect(controller.diagnostics().renderedSelectionId).toBe("sel-1");
    await controller.stop();
  });

  it("restores a blackout before the server answers, so a reload never flashes content", async () => {
    const store = createMemoryStore();
    const media = createMemoryMediaCache();
    const online = createFakeHost({ permissions: [], routes: [] });
    const before = build({ host: online, media, store, telemetry: false });
    await before.start();
    await before.apply(state({ playback: { blackout: true } as never }));
    await settle();
    await before.stop();

    // A kiosk reloads mid-blackout and its first request has not been answered yet.
    root.dataset.blackout = "false";
    const pending = createFakeHost({ permissions: ["signage.display.view"], routes: [] });
    Object.assign(pending.context.api, { request: () => new Promise<Response>(() => undefined) });
    const after = build({ host: pending, media, store });
    void after.start();
    await settle();

    expect(root.dataset.blackout).toBe("true");
    await after.stop();
  });

  it("reports a bounded, sanitized heartbeat and nothing else", async () => {
    const beats: unknown[] = [];
    const host = createFakeHost({
      permissions: ["signage.display.view"],
      routes: [
        { method: "POST", path: "viewers/session", respond: () => jsonResponse(SESSION) },
        {
          method: "GET",
          path: /^(viewers\/[^/]+|channels\/chan-1)\/display-state$/u,
          respond: () => jsonResponse(state()),
        },
        {
          method: "POST",
          path: /^viewers\/.*\/heartbeat$/u,
          respond: ({ init }) => {
            beats.push(JSON.parse(String(init?.body)));
            return jsonResponse({ acknowledged: true, recorded: true });
          },
        },
      ],
    });
    const controller = build({ host });

    await controller.start();
    await settle();

    expect(beats.length).toBeGreaterThan(0);
    const beat = beats[0] as Record<string, unknown>;
    expect(Object.keys(beat).sort()).toEqual([
      "cachedAssetCount",
      "error",
      "offlineReady",
      "reportedContributionId",
      "reportedPlaybackRevision",
      "reportedProviderId",
      "reportedSelectionId",
      "reportedTimelineId",
    ]);
    // Identity, counts, and a code. No URL, no payload, no exception, no credential.
    const serialized = JSON.stringify(beat);
    expect(serialized).not.toContain("https://");
    expect(serialized).not.toContain("payload");
    await controller.stop();
  });

  it("keeps the frame when the server cannot be reached, and says so quietly", async () => {
    const host = createFakeHost({
      permissions: ["signage.display.view"],
      routes: [
        { method: "POST", path: "viewers/session", respond: () => jsonResponse(SESSION) },
        {
          method: "GET",
          path: /^(viewers\/[^/]+|channels\/chan-1)\/display-state$/u,
          respond: () => jsonResponse(state()),
        },
        { method: "POST", path: /^viewers\/.*\/heartbeat$/u, respond: () => jsonResponse({}) },
      ],
    });
    const controller = build({ host });
    await controller.start();
    await settle();
    const before = controller.diagnostics().renderedSelectionId;

    // Every request now fails, exactly as a dropped uplink does.
    Object.assign(host.context.api, {
      request: () => Promise.reject(new Error("network is gone")),
    });
    await controller.apply(state());
    await settle();

    expect(controller.diagnostics().renderedSelectionId).toBe(before);
    // Nothing about the failure is on screen: the slate is for having no content, not no network.
    expect(root.dataset.slate).toBe("false");
    await controller.stop();
  });

  it("registers no viewer and sends no heartbeat when telemetry is off", async () => {
    const host = createFakeHost({
      permissions: [],
      routes: [
        { method: "POST", path: "viewers/session", respond: () => jsonResponse(SESSION) },
        { method: "POST", path: /^viewers\//u, respond: () => jsonResponse({}) },
      ],
    });
    const controller = build({ host, telemetry: false });

    await controller.start();
    await controller.apply(state());
    await settle();

    // The management preview renders exactly what a wall renders and appears in no roster.
    expect(host.requests).toEqual([]);
    expect(controller.diagnostics().renderedSelectionId).toBe("sel-1");
    await controller.stop();
  });

  it("follows the server when an administrator moves it to another channel", async () => {
    const moved = { groupId: "group-2", id: "chan-2", key: "online" };
    let stateFetches = 0;
    let realtimeHandlers: { onUpdate?: (state: unknown) => void } | undefined;
    const host = createFakeHost({
      permissions: ["signage.display.view"],
      routes: [
        { method: "POST", path: "viewers/session", respond: () => jsonResponse(SESSION) },
        {
          method: "GET",
          path: /^viewers\/[^/]+\/display-state$/u,
          respond: () => {
            stateFetches += 1;
            // Registered on chan-1; moved by an administrator right after its first fetch.
            return jsonResponse(state(stateFetches === 1 ? {} : { channel: moved }));
          },
        },
        {
          method: "POST",
          path: /^viewers\/.*\/heartbeat$/u,
          respond: () => jsonResponse({ acknowledged: true, channelId: moved.id, recorded: true }),
        },
      ],
    });
    Object.assign(host.context.realtime, {
      subscribe: (_channel: string, handlers: { onUpdate?: (state: unknown) => void }) => {
        realtimeHandlers = handlers;
        return { close: () => undefined };
      },
    });
    const controller = build({ host });
    await controller.start();
    await settle();

    // The heartbeat named a different channel, so the display refetched and adopted it.
    expect(stateFetches).toBe(2);
    expect(controller.diagnostics().channelId).toBe("chan-2");

    // A change in the old group no longer concerns it; a change in the new one does.
    realtimeHandlers?.onUpdate?.({
      groups: [{ groupId: "group-1", revision: 99, selectionRevision: 1 }],
    });
    await settle();
    expect(stateFetches).toBe(2);
    realtimeHandlers?.onUpdate?.({
      groups: [{ groupId: "group-2", revision: 99, selectionRevision: 1 }],
    });
    await settle();
    expect(stateFetches).toBe(3);
    await controller.stop();
  });

  /**
   * Stage 0: moved from a group that was playing to one with nothing to show, the display adopted
   * the new assignment and kept the old group's last image on screen indefinitely. "Keep the last
   * good frame" protects a frame of the *same* assignment from a gap in it; a frame from an
   * assignment this display no longer has is not a good frame, it is stale content.
   */
  function movedToEmptyGroup(store: ReturnType<typeof createMemoryStore>) {
    const moved = { groupId: "group-2", id: "chan-2", key: "online" };
    let stateFetches = 0;
    const host = createFakeHost({
      permissions: ["signage.display.view"],
      routes: [
        { method: "POST", path: "viewers/session", respond: () => jsonResponse(SESSION) },
        {
          method: "GET",
          path: /^viewers\/[^/]+\/display-state$/u,
          respond: () => {
            stateFetches += 1;
            // Playing in group-1; moved to group-2, which has nothing, right after its first fetch.
            return jsonResponse(
              state(
                stateFetches === 1
                  ? {
                      timeline: {
                        eligibleFromMs: null,
                        eligibleUntilMs: null,
                        id: "timeline-1",
                        revision: 1,
                        slots: [
                          {
                            eligibleFromMs: null,
                            eligibleUntilMs: null,
                            enabled: true,
                            estimatedDurationMs: 5000,
                            id: "slot-1",
                            position: 0,
                          },
                        ],
                      },
                    }
                  : {
                      channel: moved,
                      current: null,
                      playback: {
                        activeTimelineId: null,
                        blackout: false,
                        currentSelectionId: null,
                        currentSlotId: null,
                        deadlineAtMs: null,
                        emptyBecause: "nothing-now",
                        pendingTimelineId: null,
                        remainingMs: null,
                        revision: 1,
                        selectionRevision: null,
                        startedAtMs: null,
                        transport: "playing",
                      },
                      selections: [],
                    },
              ),
            );
          },
        },
        {
          method: "POST",
          path: /^viewers\/.*\/heartbeat$/u,
          respond: () => jsonResponse({ acknowledged: true, channelId: moved.id, recorded: true }),
        },
      ],
    });
    return { fetches: () => stateFetches, host, store };
  }

  it("stops showing the previous group's image when moved to a group with nothing to show", async () => {
    const media = createMemoryMediaCache();
    const scenario = movedToEmptyGroup(createMemoryStore());
    const controller = build({ host: scenario.host, media, store: scenario.store });
    await controller.start();
    await settle();

    expect(scenario.fetches()).toBe(2);
    const diagnostics = controller.diagnostics();
    expect(diagnostics.channelId).toBe("chan-2");
    // The old group's image is gone — not merely covered — and the wall is black.
    expect(diagnostics.renderedSelectionId).toBeUndefined();
    expect(diagnostics.renderedKey).toBeUndefined();
    expect(root.dataset.slate).toBe("false");
    expect(root.querySelector("img.signage-layer__foreground[src]")).toBeNull();
    await controller.stop();
  });

  it("does not bring the previous group's content back from local state after that move", async () => {
    const media = createMemoryMediaCache();
    const scenario = movedToEmptyGroup(createMemoryStore());
    const first = build({ host: scenario.host, media, store: scenario.store });
    await first.start();
    await settle();
    await first.stop();

    // The kiosk restarts while the server is unreachable. It resumes from what it persisted — which
    // must be its current assignment, not the group it was moved away from.
    const unreachable = createFakeHost({
      permissions: ["signage.display.view"],
      routes: [
        {
          method: "POST",
          path: "viewers/session",
          respond: () => {
            throw new Error("network is gone");
          },
        },
      ],
    });
    const restarted = build({ host: unreachable, media, store: scenario.store });
    await restarted.start();
    await settle();

    expect(restarted.diagnostics().renderedSelectionId).toBeUndefined();
    expect(root.dataset.slate).toBe("false");
    await restarted.stop();
  });

  it("registers again, exactly once, when it was removed from the roster", async () => {
    let sessions = 0;
    let subscriptions = 0;
    let closes = 0;
    let removed = false;
    const host = createFakeHost({
      permissions: ["signage.display.view"],
      routes: [
        {
          method: "POST",
          path: "viewers/session",
          respond: () => {
            sessions += 1;
            removed = false;
            return jsonResponse(SESSION);
          },
        },
        {
          method: "GET",
          path: /^viewers\/[^/]+\/display-state$/u,
          respond: () =>
            removed ? jsonResponse({ code: "SIGNAGE_NOT_FOUND" }, 404) : jsonResponse(state()),
        },
        {
          method: "POST",
          path: /^viewers\/.*\/heartbeat$/u,
          respond: () =>
            removed
              ? jsonResponse({ code: "SIGNAGE_NOT_FOUND" }, 404)
              : jsonResponse({ acknowledged: true }),
        },
      ],
    });
    let onUpdate: ((state: unknown) => void) | undefined;
    Object.assign(host.context.realtime, {
      subscribe: (_channel: string, handlers: { onUpdate?: (state: unknown) => void }) => {
        subscriptions += 1;
        onUpdate = handlers.onUpdate;
        return { close: () => (closes += 1) };
      },
    });
    const controller = build({ host });
    await controller.start();
    await settle();
    expect(sessions).toBe(1);

    // Removed from the roster; a realtime nudge and a heartbeat both discover it at once.
    removed = true;
    onUpdate?.({ groups: [{ groupId: "group-1", revision: 50, selectionRevision: 1 }] });
    onUpdate?.({ groups: [{ groupId: "group-1", revision: 51, selectionRevision: 1 }] });
    await settle();

    expect(sessions).toBe(2);
    // One live subscription: the old one closed, exactly one new one opened.
    expect(subscriptions - closes).toBe(1);
    expect(controller.diagnostics().renderedSelectionId).toBe("sel-1");
    await controller.stop();
  });

  it("treats a 404 that is not Signage's own as an ordinary failure, never a re-registration loop", async () => {
    let sessions = 0;
    const host = createFakeHost({
      permissions: ["signage.display.view"],
      routes: [
        {
          method: "POST",
          path: "viewers/session",
          respond: () => {
            sessions += 1;
            return jsonResponse(SESSION);
          },
        },
        {
          method: "GET",
          path: /^viewers\/[^/]+\/display-state$/u,
          // A proxy, or a server without this route — not "this viewer is gone".
          respond: () => jsonResponse({ code: "NOT_FOUND" }, 404),
        },
        { method: "POST", path: /^viewers\/.*\/heartbeat$/u, respond: () => jsonResponse({}) },
      ],
    });
    const controller = build({ host });
    await controller.start();
    await settle();
    await settle();

    expect(sessions).toBe(1);
    await controller.stop();
  });
});
