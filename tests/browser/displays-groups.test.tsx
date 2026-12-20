// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
 * The Displays page as a volunteer reads it: screens, and the groups that play together. Pairing and a
 * screen's name belong to the platform, so the page links there; audiences and content keys are kept
 * but are not part of the everyday picture.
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

async function type(input: HTMLInputElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function button(label: string, within: ParentNode = container): HTMLButtonElement | undefined {
  return [...within.querySelectorAll("button")].find(
    (candidate) => candidate.textContent?.trim() === label,
  ) as HTMLButtonElement | undefined;
}

async function chooseFromMenu(within: Element, optionLabel: string): Promise<void> {
  await click(within.querySelector("button[role='combobox']"));
  await click(
    [...within.querySelectorAll("[role='option']")].find(
      (candidate) => candidate.textContent?.trim() === optionLabel,
    ),
  );
}

async function mount(host: FakeHost): Promise<void> {
  await act(async () => {
    root.render(<SignageDashboard context={host.context} />);
  });
  await settle();
}

function snapshot(groupId: string, activeTimelineId: string | null) {
  return {
    activeTimelineId,
    blackout: false,
    currentSelectionId: null,
    currentSlotId: null,
    deadlineAtMs: null,
    groupId,
    pendingTimelineId: null,
    remainingMs: null,
    revision: 1,
    scheduledActivationAtMs: null,
    scheduledTimelineId: null,
    selectionRevision: null,
    serverNowMs: Date.now(),
    startedAtMs: null,
    staticAssetId: null,
    transport: activeTimelineId === null ? "idle" : "playing",
  };
}

const MAIN = {
  channels: [{ id: "main-default", isDefault: true, key: "default", name: "Default" }],
  id: "group-main",
  name: "Main",
  playback: snapshot("group-main", "timeline-1"),
  revision: 1,
};
const NURSERY = {
  channels: [{ id: "nursery-default", isDefault: true, key: "default", name: "Default" }],
  id: "group-nursery",
  name: "Nursery",
  playback: snapshot("group-nursery", null),
  revision: 1,
};

function screen(id: string, overrides: Record<string, unknown> = {}) {
  return {
    cachedAssetCount: 0,
    channelId: "main-default",
    deviceId: `device-${id}-aaaa1111`,
    id,
    lastError: null,
    lastSeenAtMs: Date.now() - 5000,
    name: "New display",
    offlineReady: true,
    online: true,
    reportedContributionId: null,
    reportedProviderId: null,
    reportedSelectionId: null,
    reportedTimelineId: null,
    ...overrides,
  };
}

function routes(options: {
  readonly groups?: readonly unknown[];
  readonly viewers?: readonly unknown[];
  readonly extra?: readonly FakeHostRoute[];
}): FakeHostRoute[] {
  return [
    ...(options.extra ?? []),
    { method: "GET", path: "settings", respond: () => jsonResponse(FAKE_SETTINGS) },
    {
      method: "GET",
      path: "channel-groups",
      respond: () => jsonResponse({ groups: options.groups ?? [MAIN] }),
    },
    {
      method: "GET",
      path: "timelines",
      respond: () =>
        jsonResponse({
          timelines: [
            {
              description: null,
              eligibleFrom: null,
              eligibleUntil: null,
              id: "timeline-1",
              name: "Sunday morning",
              revision: 1,
              updatedAt: "2026-10-01T15:00:00.000Z",
            },
          ],
        }),
    },
    {
      method: "GET",
      path: "viewers",
      respond: () => jsonResponse({ viewers: options.viewers ?? [] }),
    },
    { method: "GET", path: "providers", respond: () => jsonResponse({ providers: [] }) },
    { method: "GET", path: /^channels\/.*\/display-state$/u, respond: () => jsonResponse({}) },
    {
      method: "GET",
      path: "playback/group-main",
      respond: () => jsonResponse({ current: null, history: [], snapshot: MAIN.playback }),
    },
    { method: "GET", path: "images", respond: () => jsonResponse({ images: [] }) },
  ];
}

function hostWith(options: Parameters<typeof routes>[0], manage = true): FakeHost {
  return createFakeHost({
    navigation: createFakeNavigation({ initialPath: "displays" }),
    permissions: manage ? ["signage.view", "signage.displays.manage"] : ["signage.view"],
    routes: routes(options),
  });
}

describe("Adding a display", () => {
  it("is a link to the platform's Settings → Displays, and Signage keeps no copy of the steps", async () => {
    await mount(hostWith({ viewers: [screen("s1")] }));

    const add = container.querySelector("[data-testid='signage-add-display']") as HTMLAnchorElement;
    expect(add.textContent?.trim()).toBe("Add display");
    expect(add.getAttribute("href")).toBe("/settings/displays");
    expect(container.textContent).not.toMatch(
      /Pair a display|six-digit|three short steps|setup address/iu,
    );
  });

  it("says there are none, once, only when there really are none", async () => {
    await mount(hostWith({ viewers: [] }));
    expect(container.textContent).toContain("No displays yet");
    expect(container.textContent).toContain(
      "Screens paired in Settings → Displays join the Main group.",
    );
  });

  it("shows no empty state at all once a screen exists", async () => {
    await mount(hostWith({ viewers: [screen("s1")] }));
    expect(container.textContent).not.toContain("No displays yet");
  });
});

describe("Naming a screen", () => {
  it("does not call a screen unnamed because Signage cannot read the name Settings gave it", async () => {
    await mount(
      hostWith({ viewers: [screen("s1"), screen("s2", { deviceId: "device-s2-bbbb2222" })] }),
    );

    const text = container.textContent ?? "";
    expect(text).not.toMatch(/Needs a name|New display/u);
    // It says where the name lives, and tells two such screens apart without inventing a name.
    expect(text).toContain("Named in Settings → Displays");
    expect(text).toContain("…1111");
    expect(text).toContain("…2222");
  });

  it("shows a label set here as the screen's name, and saves one from the keyboard", async () => {
    const patches: unknown[] = [];
    await mount(
      hostWith({
        extra: [
          {
            method: "PATCH",
            path: "viewers/s1",
            respond: ({ init }) => {
              patches.push(JSON.parse(String(init?.body)));
              return jsonResponse({});
            },
          },
        ],
        viewers: [screen("s1", { name: "Lobby TV" })],
      }),
    );
    expect(container.querySelector(".signage-display__name")?.textContent).toBe("Lobby TV");

    await click(container.querySelector("button[aria-label='Label Lobby TV']"));
    const field = container.querySelector(".signage-display input") as HTMLInputElement;
    expect(field.value).toBe("Lobby TV");
    await type(field, "Foyer TV");
    await click(button("Save"));
    expect(patches).toEqual([{ name: "Foyer TV" }]);
  });
});

describe("Groups", () => {
  it("shows each group with the timeline it is playing, and the screens in it", async () => {
    await mount(
      hostWith({
        groups: [MAIN, NURSERY],
        viewers: [screen("s1"), screen("s2", { channelId: "nursery-default" })],
      }),
    );

    const [main, nursery] = [...container.querySelectorAll(".signage-group")];
    expect(main?.textContent).toContain("Main");
    expect(main?.textContent).toContain("Playing Sunday morning");
    expect(main?.querySelectorAll(".signage-display")).toHaveLength(1);
    expect(nursery?.textContent).toContain("Nursery");
    expect(nursery?.textContent).toContain("Nothing is playing");
    expect(nursery?.querySelectorAll(".signage-display")).toHaveLength(1);
  });

  it("moves a screen to another group in one choice, onto that group's default channel", async () => {
    const patches: unknown[] = [];
    await mount(
      hostWith({
        extra: [
          {
            method: "PATCH",
            path: "viewers/s1",
            respond: ({ init }) => {
              patches.push(JSON.parse(String(init?.body)));
              return jsonResponse({});
            },
          },
        ],
        groups: [MAIN, NURSERY],
        viewers: [screen("s1")],
      }),
    );

    await chooseFromMenu(container.querySelector(".signage-display__group") as Element, "Nursery");
    expect(patches).toEqual([{ channelId: "nursery-default" }]);
    expect(container.textContent).toContain("Moved to Nursery");
  });

  it("makes a group from a one-question dialog", async () => {
    const created: unknown[] = [];
    await mount(
      hostWith({
        extra: [
          {
            method: "POST",
            path: "channel-groups",
            respond: ({ init }) => {
              created.push(JSON.parse(String(init?.body)));
              return jsonResponse(NURSERY, 201);
            },
          },
        ],
        viewers: [screen("s1")],
      }),
    );

    expect(container.querySelector("input[placeholder='Nursery hallway']")).toBeNull();
    await click(button("New group"));
    const dialog = container.querySelector("[data-testid='signage-new-group-dialog']") as Element;
    await type(dialog.querySelector("input") as HTMLInputElement, "Nursery hallway");
    await click(button("Create group", dialog));
    expect(created).toEqual([{ name: "Nursery hallway" }]);
  });

  it("always keeps the last group, and says so rather than offering a button that cannot work", async () => {
    await mount(hostWith({ viewers: [screen("s1")] }));
    expect(container.textContent).toContain("Always kept");
    expect(button("Delete group")).toBeUndefined();
  });

  it("gives a screen that is in no group a place to start, not a silent gap", async () => {
    await mount(hostWith({ viewers: [screen("s1", { channelId: null })] }));
    const lost = container.querySelector(".signage-unassigned");
    expect(lost?.textContent).toContain("Not in a group");
    expect(lost?.querySelector(".signage-display__group")).not.toBeNull();
  });
});

describe("A screen's status", () => {
  it("is what the screen reported, and a removable entry only when it is offline", async () => {
    await mount(
      hostWith({
        viewers: [
          screen("on", { online: true }),
          screen("off", { lastSeenAtMs: Date.now() - 3 * 3_600_000, online: false }),
        ],
      }),
    );

    const on = container.querySelector("[data-testid='signage-display-on']");
    const off = container.querySelector("[data-testid='signage-display-off']");
    expect(on?.textContent).toContain("Online");
    expect(off?.textContent).toContain("Offline");
    expect(off?.textContent).toContain("Seen 3h ago");
    expect(on?.querySelector("[data-testid='signage-display-remove-on']")).toBeNull();
    expect(off?.querySelector("[data-testid='signage-display-remove-off']")).not.toBeNull();
  });

  it("never claims a screen is offline-ready from a count of zero", async () => {
    await mount(hostWith({ viewers: [screen("s1", { cachedAssetCount: 0, offlineReady: true })] }));
    expect(container.textContent).not.toMatch(/offline ready|0 cached|0 pictures/iu);
  });
});

describe("Previewing a screen", () => {
  it("opens what its group is showing in a dialog, and closes again", async () => {
    const host = hostWith({ viewers: [screen("s1", { name: "Lobby TV" })] });
    await mount(host);

    await click(container.querySelector("button[aria-label='Preview Lobby TV']"));
    const dialog = container.querySelector("[data-testid='signage-preview-dialog']");
    expect(dialog).not.toBeNull();
    expect(dialog?.querySelector("[data-testid='signage-preview-stage']")).not.toBeNull();
    expect(
      host.requests.some((request) => request.path === "channels/main-default/display-state"),
    ).toBe(true);

    await click(button("Close", dialog ?? container));
    expect(container.querySelector("[data-testid='signage-preview-dialog']")).toBeNull();
  });
});

describe("Audiences, kept but out of the way", () => {
  const WITH_AUDIENCE = {
    ...MAIN,
    channels: [
      { id: "main-default", isDefault: true, key: "default", name: "Default" },
      { id: "main-online", isDefault: false, key: "online", name: "Online" },
    ],
  };

  it("stays closed and unmentioned for a church that uses none", async () => {
    await mount(hostWith({ viewers: [screen("s1")] }));
    const advanced = container.querySelector(
      "[data-testid='signage-audiences']",
    ) as HTMLDetailsElement;
    expect(advanced.open).toBe(false);
    // Nothing of the audience model is on the everyday part of the page.
    expect(container.querySelector(".signage-group")?.textContent).not.toMatch(/audience/iu);
  });

  it("opens by itself when audiences exist, shows which one a screen is on, and still manages them", async () => {
    const assigned: unknown[] = [];
    const added: unknown[] = [];
    await mount(
      hostWith({
        extra: [
          {
            method: "PATCH",
            path: "viewers/s1",
            respond: ({ init }) => {
              assigned.push(JSON.parse(String(init?.body)));
              return jsonResponse({});
            },
          },
          {
            method: "POST",
            path: "channel-groups/group-main/channels",
            respond: ({ init }) => {
              added.push(JSON.parse(String(init?.body)));
              return jsonResponse({}, 201);
            },
          },
        ],
        groups: [WITH_AUDIENCE],
        viewers: [screen("s1", { channelId: "main-online" })],
      }),
    );

    const advanced = container.querySelector(
      "[data-testid='signage-audiences']",
    ) as HTMLDetailsElement;
    expect(advanced.open).toBe(true);
    // The screen is still in its group, and its audience is a badge, not a configuration form.
    expect(container.querySelector(".signage-display")?.textContent).toContain("Audience: Online");

    // Reassigning its audience works exactly as before.
    const field = [...advanced.querySelectorAll(".ek-field")].find((entry) =>
      entry.textContent?.includes("Paired screen"),
    ) as Element;
    await chooseFromMenu(field, "Default");
    expect(assigned).toEqual([{ channelId: "main-default" }]);

    // And so does adding one, from its name alone.
    const form = advanced.querySelector("[data-testid='signage-add-channel']") as Element;
    await type(form.querySelector("input") as HTMLInputElement, "Overflow room");
    await click(button("Add audience", form));
    expect(added).toEqual([{ key: "overflow-room", name: "Overflow room" }]);
  });
});

describe("The page's controls", () => {
  it("are the shared select menu throughout, never a browser dropdown", async () => {
    await mount(hostWith({ groups: [MAIN, NURSERY], viewers: [screen("s1")] }));
    expect(container.querySelector("select")).toBeNull();
    expect(container.querySelector(".signage-display__group .ek-select-menu")).not.toBeNull();
  });

  it("offers a viewer-only operator the screens and their status, and nothing to change", async () => {
    await mount(hostWith({ groups: [MAIN, NURSERY], viewers: [screen("s1")] }, false));
    expect(container.textContent).toContain("Plays in Main");
    expect(container.querySelector(".signage-display__group")).toBeNull();
    expect(button("New group")).toBeUndefined();
    expect(button("Label")).toBeUndefined();
    // Looking is allowed: the preview is not a change.
    expect(container.querySelector("button[aria-label^='Preview']")).not.toBeNull();
  });
});
