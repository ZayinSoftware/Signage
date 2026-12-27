// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfirmButton, describeFailure } from "../../src/ui/panels/shared.js";
import { SignageDashboard } from "../../src/ui/SignageDashboard.js";
import {
  createFakeHost,
  createFakeNavigation,
  FAKE_SETTINGS,
  type FakeHost,
  type FakeHostRoute,
  jsonResponse,
} from "./support/fake-host.js";

/**
 * What an operator needs to be true of the management screens, written as the failures they met:
 * a library too long to pin from, a "Now showing" that read like a database row, a refusal in the
 * API's words, a display that looked unnamed, and a delete that asked in the wrong place.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

async function settle(): Promise<void> {
  for (let index = 0; index < 8; index += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function click(element: Element | null | undefined): Promise<void> {
  if (!element) {
    throw new Error("Expected an element to click.");
  }
  await act(async () => (element as HTMLElement).click());
  await settle();
}

function button(label: string, within: ParentNode = container): HTMLButtonElement | undefined {
  return [...within.querySelectorAll("button")].find(
    (candidate) => candidate.textContent?.trim() === label,
  ) as HTMLButtonElement | undefined;
}

function buttonLabelled(label: string): HTMLButtonElement | undefined {
  return container.querySelector(`button[aria-label="${label}"]`) as HTMLButtonElement | undefined;
}

async function mount(host: FakeHost): Promise<void> {
  await act(async () => {
    root.render(<SignageDashboard context={host.context} />);
  });
  await settle();
}

const NATIVE = "signage.native-images";

function playbackSnapshot(overrides: Record<string, unknown> = {}) {
  return {
    activeTimelineId: "timeline-1",
    blackout: false,
    currentSelectionId: "sel-1",
    currentSlotId: "slot-1",
    deadlineAtMs: 1_700_000_007_000,
    emptyBecause: null,
    groupId: "group-1",
    pendingTimelineId: null,
    remainingMs: 5000,
    revision: 2,
    scheduledActivationAtMs: null,
    scheduledTimelineId: null,
    selectionRevision: 1,
    serverNowMs: 1_700_000_000_000,
    startedAtMs: 1_700_000_000_000,
    staticAssetId: null,
    transport: "playing",
    ...overrides,
  };
}

function group(name = "Main", id = "group-1") {
  return {
    channels: [{ id: `${id}-chan`, isDefault: true, key: "default", name: "Default" }],
    id,
    name,
    playback: playbackSnapshot({ groupId: id }),
    revision: 1,
  };
}

function image(id: string, displayName: string) {
  return {
    byteSize: 1000,
    contentType: "image/png",
    createdAt: "2026-10-01T15:00:00.000Z",
    displayName,
    expiresAt: null,
    height: 1080,
    id,
    originalFilename: displayName,
    renditions: [
      {
        expiresAt: "2026-10-02T15:00:00.000Z",
        height: 90,
        kind: "thumbnail",
        url: `https://storage.example.test/${id}.png`,
        width: 160,
      },
    ],
    status: "ready",
    width: 1920,
  };
}

const TIMELINE = {
  description: null,
  eligibleFrom: null,
  eligibleUntil: null,
  id: "timeline-1",
  name: "Sunday morning",
  revision: 3,
  updatedAt: "2026-10-01T15:00:00.000Z",
};

function baseRoutes(extra: readonly FakeHostRoute[] = []): FakeHostRoute[] {
  return [
    ...extra,
    { method: "GET", path: "settings", respond: () => jsonResponse(FAKE_SETTINGS) },
    {
      method: "GET",
      path: "channel-groups",
      respond: () => jsonResponse({ groups: [group()] }),
    },
    { method: "GET", path: "timelines", respond: () => jsonResponse({ timelines: [TIMELINE] }) },
    { method: "GET", path: "providers", respond: () => jsonResponse({ providers: [] }) },
    { method: "GET", path: "images", respond: () => jsonResponse({ images: [] }) },
    { method: "GET", path: "viewers", respond: () => jsonResponse({ viewers: [] }) },
    {
      method: "GET",
      path: "playback/group-1",
      respond: () => jsonResponse({ current: null, history: [], snapshot: playbackSnapshot() }),
    },
  ];
}

describe("Playback speaks in the operator's words", () => {
  it("names the image on screen, not the identifier the database gave it", async () => {
    const id = "182d9381-0b31-43fb-9853-17f15855b2ee";
    const host = createFakeHost({
      permissions: ["signage.view"],
      routes: baseRoutes([
        {
          method: "GET",
          path: "images",
          respond: () => jsonResponse({ images: [image(id, "Welcome banner")] }),
        },
        {
          method: "GET",
          path: "playback/group-1",
          respond: () =>
            jsonResponse({
              current: {
                deadlineAtMs: 1_700_000_007_000,
                durationMs: 7000,
                id: "sel-1",
                itemId: id,
                itemRevision: "1",
                providerId: NATIVE,
                rendererContributionId: "signage.native-image",
                revision: 1,
                stale: false,
                startedAtMs: 1_700_000_000_000,
                withdrawn: false,
              },
              history: [
                {
                  id: "sel-0",
                  itemId: id,
                  providerId: NATIVE,
                  sequence: 1,
                  startedAtMs: 1_699_999_990_000,
                },
              ],
              snapshot: playbackSnapshot(),
            }),
        },
      ]),
    });
    await mount(host);

    const text = container.textContent ?? "";
    expect(text).toContain("Welcome banner");
    expect(text).toContain("Signage images");
    // Neither the identifier nor the provider's internal name is something staff should have to read.
    expect(text).not.toContain(id);
    expect(text).not.toContain(NATIVE);
    expect(text).not.toMatch(/\bRenderer\b/u);
  });

  it("says what to do when nothing is playing, and links to the page where it is done", async () => {
    const host = createFakeHost({
      navigation: createFakeNavigation(),
      permissions: ["signage.view"],
      routes: baseRoutes([
        {
          method: "GET",
          path: "channel-groups",
          respond: () =>
            jsonResponse({
              groups: [
                {
                  ...group(),
                  playback: playbackSnapshot({ activeTimelineId: null, transport: "idle" }),
                },
              ],
            }),
        },
        {
          method: "GET",
          path: "playback/group-1",
          respond: () =>
            jsonResponse({
              current: null,
              history: [],
              snapshot: playbackSnapshot({ activeTimelineId: null, transport: "idle" }),
            }),
        },
      ]),
    });
    await mount(host);

    expect(container.textContent).toContain("No timeline is playing");
    const link = [...container.querySelectorAll("a")].find(
      (anchor) => anchor.textContent?.trim() === "Choose a timeline",
    );
    // A real link into the Timelines page, built by the host: Signage draws no address of its own.
    expect(link?.getAttribute("href")).toBe("/signage/timelines");
  });

  it.each([
    ["nothing-now", "Screens are black until it does."],
    ["content-failed", "This timeline's content can't be loaded right now."],
  ])("says what the screens show when a timeline has nothing up: %s", async (reason, words) => {
    const snapshot = playbackSnapshot({
      currentSelectionId: null,
      emptyBecause: reason,
      transport: "idle",
    });
    const host = createFakeHost({
      navigation: createFakeNavigation(),
      permissions: ["signage.view"],
      routes: baseRoutes([
        {
          method: "GET",
          path: "channel-groups",
          respond: () => jsonResponse({ groups: [{ ...group(), playback: snapshot }] }),
        },
        {
          method: "GET",
          path: "playback/group-1",
          respond: () => jsonResponse({ current: null, history: [], snapshot }),
        },
      ]),
    });
    await mount(host);

    expect(container.textContent).toContain(words);
  });
});

describe("Adding content to a timeline", () => {
  it("asks before deleting a timeline, in the shared dialog, and Cancel leaves it alone", async () => {
    const deleted: string[] = [];
    const host = createFakeHost({
      navigation: createFakeNavigation({ initialPath: "timelines" }),
      permissions: ["signage.view", "signage.timelines.manage"],
      routes: baseRoutes([
        {
          method: "GET",
          path: "timelines/timeline-1",
          respond: () => jsonResponse({ slots: [], sources: [], timeline: TIMELINE }),
        },
        {
          method: "DELETE",
          path: "timelines/timeline-1",
          respond: ({ path }) => {
            deleted.push(path);
            return new Response(null, { status: 204 });
          },
        },
      ]),
    });
    await mount(host);
    await click(buttonLabelled("Edit Sunday morning"));

    await click(button("Delete timeline"));
    const dialog = container.querySelector("[data-testid='signage-timeline-delete-dialog']");
    expect(dialog?.textContent).toContain("Delete Sunday morning?");
    expect(dialog?.textContent).toContain("Images stay in your library");

    await click(button("Cancel", dialog ?? container));
    expect(deleted).toEqual([]);

    await click(button("Delete timeline"));
    const reopened = container.querySelector("[data-testid='signage-timeline-delete-dialog']");
    await click(button("Delete timeline", reopened ?? container));
    expect(deleted).toEqual(["timelines/timeline-1"]);
  });
});

describe("Activating a timeline sticks", () => {
  it("is still active after Signage is closed and opened again, because the server holds it", async () => {
    let active: string | null = null;
    const routes = baseRoutes([
      {
        method: "GET",
        path: "channel-groups",
        respond: () =>
          jsonResponse({
            groups: [{ ...group(), playback: playbackSnapshot({ activeTimelineId: active }) }],
          }),
      },
      {
        method: "GET",
        path: "playback/group-1",
        respond: () =>
          jsonResponse({
            current: null,
            history: [],
            snapshot: playbackSnapshot({ activeTimelineId: active }),
          }),
      },
      {
        method: "POST",
        path: "playback/group-1/activate",
        respond: ({ init }) => {
          active = (JSON.parse(String(init?.body)) as { timelineId: string }).timelineId;
          return jsonResponse(playbackSnapshot({ activeTimelineId: active }));
        },
      },
    ]);
    const first = createFakeHost({
      navigation: createFakeNavigation({ initialPath: "timelines" }),
      permissions: ["signage.view", "signage.playback.control"],
      routes,
    });
    await mount(first);
    await click(buttonLabelled("Activate Sunday morning"));
    expect(active).toBe("timeline-1");

    await act(async () => root.unmount());
    root = createRoot(container);
    const second = createFakeHost({
      navigation: createFakeNavigation({ initialPath: "timelines" }),
      permissions: ["signage.view", "signage.playback.control"],
      routes,
    });
    await mount(second);

    expect(container.textContent).toContain("Active in Main");
    expect(buttonLabelled("Active Sunday morning")?.disabled).toBe(true);
  });
});

describe("Refusals are explained, not quoted", () => {
  it("turns the API's fixed messages into something an operator can act on", () => {
    const failure = (code: string, status: number, detail?: Record<string, string>) => ({
      code,
      message: "The request conflicts with the current state.",
      status,
      ...(detail === undefined ? {} : { detail }),
    });

    expect(describeFailure(failure("SIGNAGE_CONFLICT", 409, { reason: "last-group" }))).toMatch(
      /always keeps at least one channel group/u,
    );
    expect(describeFailure(failure("SIGNAGE_ASSET_IN_USE", 409))).toMatch(
      /Remove it from there first/u,
    );
    expect(describeFailure(failure("SIGNAGE_NOT_FOUND", 404))).toMatch(/no longer exists/u);
    // No response at all is a different problem from a refusal, and says so.
    expect(
      describeFailure({
        code: "SIGNAGE_REQUEST_FAILED",
        message: "Signage could not be reached.",
        status: 0,
      }),
    ).toMatch(/Check your connection/u);
    // A code Signage has no better words for keeps the server's own.
    expect(
      describeFailure({
        code: "SIGNAGE_IMAGE_ANIMATED",
        message: "Animated images are not supported.",
        status: 415,
      }),
    ).toBe("Animated images are not supported.");
  });
});

describe("A two-step confirmation", () => {
  it("returns keyboard focus to the button that was pressed when it is stood down", async () => {
    const confirmed: string[] = [];
    await act(async () => {
      root.render(
        <ConfirmButton
          confirmLabel="Delete this image"
          label="Delete"
          onConfirm={() => confirmed.push("deleted")}
        />,
      );
    });
    const opener = button("Delete") as HTMLButtonElement;
    await click(opener);
    expect(button("Delete this image")).toBeDefined();

    // Escape stands it down: nothing was deleted, and focus is not lost to the top of the page.
    await act(async () => {
      container
        .querySelector("fieldset")
        ?.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Escape" }));
    });
    await settle();
    expect(confirmed).toEqual([]);
    expect(button("Delete this image")).toBeUndefined();
    expect(document.activeElement).toBe(button("Delete"));
  });
});
