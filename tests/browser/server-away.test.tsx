// @vitest-environment happy-dom
import { createHash } from "node:crypto";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SignageDashboard } from "../../src/ui/SignageDashboard.js";
import {
  createFakeHost,
  createFakeNavigation,
  FAKE_SETTINGS,
  type FakeHostRoute,
  jsonResponse,
} from "./support/fake-host.js";
import { act, beginSteps, endSteps } from "./support/react-steps.js";

/**
 * The server goes away for seconds when a module changes and for minutes when the platform is
 * updated, while Signage's pages stay open. What is on them stays, nothing is sent twice by itself,
 * and what became of a save that got no answer is read as soon as the server answers again.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;

beforeEach(() => {
  beginSteps();
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  // First: ending the steps waits for a real moment.
  vi.useRealTimers();
  await endSteps(() => root.unmount());
  container.remove();
});

const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const click = async (element: Element | null | undefined) => {
  if (!element) throw new Error("Expected an element to click.");
  await act(async () => (element as HTMLElement).click());
  await pass(0);
};
const type = (input: HTMLInputElement, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
const button = (label: string) =>
  [...container.querySelectorAll("button")].find((found) => found.textContent?.trim() === label);
const names = () =>
  [...container.querySelectorAll(".signage-timeline-row__name")].map((name) => name.textContent);
const byTestId = (testId: string) => container.querySelector(`[data-testid="${testId}"]`);

const group = (id: string, name: string) => ({
  channels: [{ id: `channel-${id}`, isDefault: true, key: "default", name: "Default" }],
  id,
  name,
  playback: snapshot(id, "playing"),
  revision: 1,
});
const snapshot = (groupId: string, transport: string) => ({
  activeTimelineId: "timeline-1",
  blackout: false,
  currentSelectionId: null,
  currentSlotId: null,
  deadlineAtMs: null,
  groupId,
  pendingTimelineId: null,
  remainingMs: null,
  revision: 2,
  scheduledActivationAtMs: null,
  scheduledTimelineId: null,
  selectionRevision: null,
  serverNowMs: 1_700_000_000_000,
  startedAtMs: null,
  staticAssetId: null,
  transport,
});
const sha256 = (bytes: string) => createHash("sha256").update(bytes).digest("hex");
const image = (id: string, displayName: string, bytes = id) => ({
  byteSize: 1000,
  contentSha256: sha256(bytes),
  contentType: "image/png",
  createdAt: "2026-10-01T15:00:00.000Z",
  displayName,
  expiresAt: null,
  folderId: null as string | null,
  height: 1080,
  id,
  originalFilename: displayName,
  renditions: [],
  status: "ready",
  width: 1920,
});

/** Signage's server, which can stop answering before or after it did what it was asked. */
function server() {
  const timelines = [{ id: "timeline-1", name: "Sunday" }];
  const slots: string[] = [];
  const groups = [group("group-1", "Main"), group("group-2", "Nursery")];
  const images = [image("img-1", "Welcome"), image("img-2", "Offering")];
  const posts: string[] = [];
  const filed: string[] = [];
  const state = {
    /**
     * `keeps-it-and-goes`: the next POST is done, and its answer is lost. `keeps-it-and-fails`: it is
     * done, and the server says that something went wrong. `slow`: a read is answered on `release()`.
     */
    answers: "here" as
      | "fails"
      | "gone"
      | "here"
      | "keeps-it-and-fails"
      | "keeps-it-and-goes"
      | "refuses"
      | "slow",
    release: (): void => undefined,
  };
  const gone = () => new Response("", { status: 503 });
  const failed = (code = "SIGNAGE_OPERATION_FAILED", status = 500) =>
    jsonResponse({ code, message: "The operation could not be completed." }, status);
  const view = (timeline: { id: string; name: string }) => ({
    description: null,
    eligibleFrom: null,
    eligibleUntil: null,
    revision: 1,
    updatedAt: "2026-10-01T15:00:00.000Z",
    ...timeline,
  });
  const detail = (id: string) => ({
    slots: slots.map((itemId, position) => ({
      durationOverrideMs: null,
      eligibleFrom: null,
      eligibleUntil: null,
      enabled: true,
      id: `slot-${position}`,
      itemId,
      kind: "pinned-item",
      position,
      presentation: {
        backgroundColor: null,
        backgroundDarkened: null,
        backgroundMode: null,
        blurPixels: null,
        foregroundShadow: null,
      },
      providerId: "signage.native-images",
      sourceId: null,
    })),
    sources: [],
    timeline: view(timelines.find((timeline) => timeline.id === id) ?? { id, name: "" }),
  });
  const reads: [string | RegExp, (path: string) => unknown][] = [
    ["settings", () => FAKE_SETTINGS],
    ["channel-groups", () => ({ groups })],
    ["timelines", () => ({ timelines: timelines.map(view) })],
    [/^timelines\/[^/]+$/u, (path) => detail(path.slice("timelines/".length))],
    ["providers", () => ({ providers: [] })],
    ["images", () => ({ images: [...images] })],
    [
      "image-folders",
      () => ({
        folders: [
          { createdAt: "2026-10-01T10:00:00.000Z", id: "easter", imageCount: 0, name: "Easter" },
        ],
      }),
    ],
    [
      /^playback\/[^/]+$/u,
      (path) => ({
        current: null,
        history: [],
        snapshot: snapshot(
          path.slice("playback/".length),
          path.endsWith("group-1") ? "playing" : "paused",
        ),
      }),
    ],
  ];
  const routes: FakeHostRoute[] = [
    ...reads.map(([path, read]) => ({
      method: "GET",
      path,
      respond: async (request: { readonly path: string }) => {
        if (state.answers === "gone") return gone();
        if (state.answers === "fails") return failed("SIGNAGE_STORAGE_UNAVAILABLE", 503);
        if (state.answers === "refuses") return failed("SIGNAGE_NOT_FOUND", 404);
        if (state.answers === "slow") {
          await new Promise<void>((resolve) => {
            state.release = resolve;
          });
        }
        return jsonResponse(read(request.path));
      },
    })),
    {
      method: "POST",
      path: /^images\?/u,
      respond: async ({ init, path }) => {
        if (state.answers === "gone") return gone();
        posts.push("images");
        const name = new URLSearchParams(path.slice("images?".length)).get("filename") ?? "";
        const bytes = await (init as unknown as { body: Blob }).body.text();
        const stored = images.find((known) => known.contentSha256 === sha256(bytes));
        const added = stored ?? image(`img-${images.length + 1}`, name, bytes);
        if (stored === undefined) images.push(added);
        if (state.answers === "keeps-it-and-goes") {
          state.answers = "gone";
          return gone();
        }
        return state.answers === "keeps-it-and-fails"
          ? failed("SIGNAGE_STORAGE_UNAVAILABLE", 503)
          : jsonResponse({ deduplicated: stored !== undefined, image: added }, 201);
      },
    },
    {
      method: "PATCH",
      path: "timelines/timeline-1",
      respond: () => (state.answers === "fails" ? failed() : jsonResponse(detail("timeline-1"))),
    },
    {
      method: "PATCH",
      path: /^images\/[^/]+$/u,
      respond: ({ init, path }) => {
        const { folderId } = JSON.parse(String(init?.body)) as { folderId: string };
        filed.push(`${path.slice("images/".length)} in ${folderId}`);
        const at = images.findIndex((known) => path.endsWith(known.id));
        images[at] = { ...(images[at] as (typeof images)[number]), folderId };
        return jsonResponse({ image: images[at] });
      },
    },
    {
      method: "POST",
      path: /^timelines(\/[^/]+\/slots)?$/u,
      respond: ({ init, path }) => {
        if (state.answers === "gone") return gone();
        posts.push(path);
        const body = JSON.parse(String(init?.body)) as { itemId?: string; name?: string };
        const id = path === "timelines" ? `timeline-${timelines.length + 1}` : "timeline-1";
        if (body.name !== undefined) timelines.push({ id, name: body.name });
        if (body.itemId !== undefined) slots.push(body.itemId);
        if (state.answers === "keeps-it-and-goes" && body.itemId !== "img-1") {
          state.answers = "gone";
          return gone();
        }
        return state.answers === "keeps-it-and-fails" ? failed() : jsonResponse(detail(id), 201);
      },
    },
  ];
  return { filed, images, posts, routes, slots, state };
}

async function open(at: string) {
  const signage = server();
  const host = createFakeHost({
    navigation: createFakeNavigation({ initialPath: at }),
    permissions: [
      "signage.view",
      "signage.assets.manage",
      "signage.timelines.manage",
      "signage.playback.control",
    ],
    routes: signage.routes,
  });
  const show = () => act(async () => root.render(<SignageDashboard context={host.context} />));
  return { ...signage, show };
}

describe("Signage's pages while the server is away", () => {
  it("shows a new timeline whose answer was lost, and never sends it again by itself", async () => {
    const { posts, show, state } = await open("timelines");
    await show();
    await pass(0);
    await click(button("New timeline"));
    const dialog = byTestId("signage-new-timeline-dialog");
    await type(dialog?.querySelector("input") as HTMLInputElement, "Easter");
    state.answers = "keeps-it-and-goes";
    await click(button("Create timeline"));
    expect(container.textContent).toContain(
      "This may already be saved. Check before you try again.",
    );
    expect(names()).toEqual(["Sunday"]);
    await pass(60_000);
    // The page is still there, with what was typed.
    expect(names()).toEqual(["Sunday"]);
    expect(button("Create timeline")).toBeDefined();
    expect(container.textContent).toContain("may be out of date");

    state.answers = "here";
    await pass(5_000);
    expect(names()).toEqual(["Sunday", "Easter"]);
    expect(container.textContent).not.toContain("may be out of date");
    expect(posts).toEqual(["timelines"]);
  });

  it("keeps the pictures someone picked, and says how many were surely added", async () => {
    const { posts, show, slots, state } = await open("timelines");
    await show();
    await pass(0);
    await click(container.querySelector('button[aria-label="Edit Sunday"]'));
    await click(byTestId("signage-add-images"));
    const ticks = () => [
      ...(byTestId("signage-add-images-dialog")?.querySelectorAll<HTMLInputElement>(
        ".signage-pick__tile input",
      ) ?? []),
    ];
    for (const tick of ticks()) await click(tick);
    state.answers = "keeps-it-and-goes";
    await click(button("Add 2 images"));
    expect(ticks().map((tick) => tick.checked)).toEqual([true, true]);
    expect(byTestId("signage-add-images-dialog")?.textContent).toContain("Added at least 1 of 2.");
    state.answers = "here";
    await pass(5_000);
    expect(byTestId("signage-add-images-dialog")?.textContent).toContain(
      "Already in this timeline",
    );
    expect(slots).toEqual(["img-1", "img-2"]);
    expect(posts).toHaveLength(2);
  });

  it("opens by itself once the server is back", async () => {
    const { show, state } = await open("timelines");
    state.answers = "gone";
    await show();
    await pass(12_000);
    expect(container.textContent).toContain("Signage could not load this");
    state.answers = "here";
    await pass(5_000);
    expect(names()).toEqual(["Sunday"]);
  });

  it("doesn't take an error of the server for a refusal: the timeline may be there", async () => {
    const { posts, show, state } = await open("timelines");
    await show();
    await pass(0);
    await click(button("New timeline"));
    await type(
      byTestId("signage-new-timeline-dialog")?.querySelector("input") as HTMLInputElement,
      "Easter",
    );
    state.answers = "keeps-it-and-fails";
    await click(button("Create timeline"));
    expect(container.textContent).toContain("This may already be saved.");
    expect(names()).toEqual(["Sunday", "Easter"]);
    expect(posts).toEqual(["timelines"]);
  });

  it("keeps the page through an error of the server, and gives it up when it is refused", async () => {
    const { show, state } = await open("timelines");
    await show();
    await pass(0);
    await click(container.querySelector('button[aria-label="Edit Sunday"]'));
    const rename = async (to: string) => {
      await click(button("Rename"));
      await type(container.querySelector(".signage-rename input") as HTMLInputElement, to);
      await click(button("Save"));
    };
    state.answers = "fails";
    await rename("Sunday morning");
    await pass(20_000);
    expect(byTestId("signage-timeline-editor")).not.toBeNull();
    expect(names()).toEqual(["Sunday"]);
    expect(container.textContent).toContain("may be out of date");
    state.answers = "refuses";
    await pass(5_000);
    expect(byTestId("signage-timeline-editor")).toBeNull();
    expect(container.textContent).toContain("This item no longer exists.");
  });

  it("never shows one group's screen as another's, not even while the other's is on its way", async () => {
    const { show, state } = await open("");
    await show();
    await pass(0);
    const screen = () => byTestId("signage-playback");
    const choose = async (name: string) => {
      await click(container.querySelector(".signage-group-select button"));
      const options = [...document.querySelectorAll('[role="option"]')];
      await click(options.find((option) => option.textContent?.includes(name)));
    };
    expect(screen()?.textContent).toContain("Playing");

    // Asked for, and not answered yet: nothing of Main's is there to look at or to press.
    state.answers = "slow";
    await choose("Nursery");
    expect(screen()).toBeNull();
    const answerNursery = state.release;
    // Back to Main, which is known. Nursery's late answer changes nothing.
    await choose("Main");
    expect(screen()?.textContent).toContain("Playing");
    await act(async () => answerNursery());
    await pass(0);
    expect(screen()?.textContent).toContain("Playing");
    expect(screen()?.textContent).not.toContain("Paused");

    // Without an answer it is said that it couldn't be read, and it comes by itself.
    state.answers = "gone";
    await choose("Nursery");
    expect(screen()).toBeNull();
    state.answers = "here";
    await pass(5_000);
    expect(screen()?.textContent).toContain("Paused");
  });

  describe("an upload", () => {
    const uploads = () => byTestId("signage-uploads")?.textContent;
    /** Adds a picture while looking inside Easter. */
    const add = async (bytes: string) => {
      const input = byTestId("signage-upload-input") as HTMLInputElement;
      Object.defineProperty(input, "files", {
        configurable: true,
        value: [new File([bytes], "slide.png", { type: "image/png" })],
      });
      await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
    };
    /** Reading a file and its fingerprint take real moments, longer ones on a busy machine. */
    const until = async (text: string) => {
      const giveUp = performance.now() + 20_000;
      while (uploads()?.includes(text) !== true && performance.now() < giveUp) {
        await act(() => new Promise((resolve) => setImmediate(resolve)));
        await pass(0);
      }
      expect(uploads()).toContain(text);
    };
    const library = async () => {
      const signage = await open("images");
      await signage.show();
      await pass(0);
      await click(
        [...container.querySelectorAll(".signage-folder-chip")].find((chip) =>
          chip.textContent?.includes("Easter"),
        ),
      );
      return signage;
    };

    it("whose answer was lost is found in the library, which says where it is", async () => {
      const { filed, images, posts, state } = await library();
      state.answers = "keeps-it-and-goes";
      await add("new");
      await until("May be added");
      expect(uploads()).toContain("Look before you add it again.");
      expect(uploads()).not.toContain("Failed");
      await pass(30_000);
      expect(uploads()).toContain("May be added");

      state.answers = "here";
      await pass(5_000);
      await until("In your libraryNot in a folder");
      expect(uploads()).not.toContain("May be added");
      expect(filed).toEqual([]);
      expect(images).toHaveLength(3);
      expect(posts).toEqual(["images"]);
    });

    it("that the server stored before it failed is found too", async () => {
      const { filed, posts, state } = await library();
      state.answers = "keeps-it-and-fails";
      await add("new");
      await until("In your libraryNot in a folder");
      expect(filed).toEqual([]);
      expect(posts).toEqual(["images"]);
    });

    it("of a picture that was there already leaves it where it was", async () => {
      const { filed, images, state } = await library();
      state.answers = "keeps-it-and-goes";
      await add("img-1");
      await until("May be added");
      state.answers = "here";
      await pass(5_000);
      await until("In your libraryNot in a folder");
      expect(filed).toEqual([]);
      expect(images).toHaveLength(2);
    });

    // The page's own list is older than that: it can't tell whose picture it is, so it moves nothing.
    it("of a picture that someone else added meanwhile leaves theirs where it is", async () => {
      const { filed, images, posts, state } = await library();
      state.answers = "gone";
      await add("same");
      await until("May be added");
      images.push(image("img-3", "Theirs", "same"));
      state.answers = "here";
      await pass(5_000);
      await until("In your libraryNot in a folder");
      expect(filed).toEqual([]);
      expect(images[2]).toMatchObject({ displayName: "Theirs", folderId: null });
      expect(posts).toEqual([]);
    });

    it("that someone moved before it was found says where it is now, and stays there", async () => {
      const { filed, images, state } = await library();
      const move = (folderId: string | null) => {
        images[2] = { ...(images[2] as (typeof images)[number]), folderId };
      };
      state.answers = "keeps-it-and-goes";
      await add("new");
      await until("May be added");
      move("easter");
      state.answers = "here";
      await pass(5_000);
      await until("In your libraryIn “Easter”");
      expect(filed).toEqual([]);

      // Moved again: what the list says follows what the page reads next.
      move(null);
      await add("img-1");
      await until("In your libraryNot in a folder");
      expect(filed).toEqual([]);
    });

    it("that isn't there can be added again, and is never sent again by itself", async () => {
      const { filed, posts, state } = await library();
      state.answers = "gone";
      await add("new");
      await until("May be added");
      state.answers = "here";
      await pass(5_000);
      await until("Not in your library yet. It may still arrive. Adding it again is safe.");
      expect(posts).toEqual([]);
      await add("new");
      // The list is read again then, and both turn out to be the same picture, filed by the second.
      await until("slide.png✓In your libraryIn “Easter”slide.png✓Added");
      expect(posts).toEqual(["images"]);
      expect(filed).toEqual(["img-3 in easter"]);
    });
  });

  it("asks nothing more once the page is left", async () => {
    const { show, state } = await open("timelines");
    state.answers = "gone";
    await show();
    await pass(0);
    await act(async () => root.render(null));
    expect(vi.getTimerCount()).toBe(0);
  });
});
