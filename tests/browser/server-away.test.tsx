// @vitest-environment happy-dom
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
const image = (id: string, displayName: string) => ({
  byteSize: 1000,
  contentType: "image/png",
  createdAt: "2026-10-01T15:00:00.000Z",
  displayName,
  expiresAt: null,
  folderId: null,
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
  const posts: string[] = [];
  const state = {
    /** `keeps-it-and-goes`: the next POST is done, and its answer is lost. */
    answers: "here" as "gone" | "here" | "keeps-it-and-goes" | "refuses",
  };
  const gone = () => new Response("", { status: 503 });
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
    ["images", () => ({ images: [image("img-1", "Welcome"), image("img-2", "Offering")] })],
    ["image-folders", () => ({ folders: [] })],
    [
      /^playback\/[^/]+$/u,
      (path) => ({
        current: null,
        history: [],
        snapshot: snapshot(path.slice("playback/".length), "playing"),
      }),
    ],
  ];
  const routes: FakeHostRoute[] = [
    ...reads.map(([path, read]) => ({
      method: "GET",
      path,
      respond: (request: { readonly path: string }) =>
        state.answers === "gone"
          ? gone()
          : state.answers === "refuses"
            ? jsonResponse({ code: "SIGNAGE_NOT_FOUND", message: "Not found." }, 404)
            : jsonResponse(read(request.path)),
    })),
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
        return jsonResponse(detail(id), 201);
      },
    },
  ];
  return { posts, routes, slots, state };
}

async function open(at: string) {
  const signage = server();
  const host = createFakeHost({
    navigation: createFakeNavigation({ initialPath: at }),
    permissions: ["signage.view", "signage.timelines.manage", "signage.playback.control"],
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
    expect(container.textContent).toContain("can’t be reached right now");

    state.answers = "here";
    await pass(5_000);
    expect(names()).toEqual(["Sunday", "Easter"]);
    expect(container.textContent).not.toContain("can’t be reached right now");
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

  it("never shows one group's screen as another's", async () => {
    const { show, state } = await open("");
    await show();
    await pass(0);
    expect(container.querySelector('[data-testid="signage-playback"]')).not.toBeNull();
    state.answers = "gone";
    await click(container.querySelector(".signage-group-select button"));
    await click(
      [...document.querySelectorAll('[role="option"]')].find((option) =>
        option.textContent?.includes("Nursery"),
      ),
    );
    expect(container.querySelector('[data-testid="signage-playback"]')).toBeNull();
    state.answers = "here";
    await pass(5_000);
    expect(container.querySelector('[data-testid="signage-playback"]')).not.toBeNull();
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
