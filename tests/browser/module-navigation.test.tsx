// @vitest-environment happy-dom
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SIGNAGE_DECLARED_PAGES } from "../../src/ui/navigation.js";
import { SignageDashboard } from "../../src/ui/SignageDashboard.js";
import {
  createFakeHost,
  createFakeNavigation,
  FAKE_SETTINGS,
  type FakeHost,
  type FakeNavigation,
  jsonResponse,
} from "./support/fake-host.js";
import { act, beginSteps, endSteps } from "./support/react-steps.js";

/**
 * Signage's pages, as the Dashboard's module-focused sidebar drives them (manifest v9, platform ADR
 * 0063 and ADR 0068).
 *
 * The sidebar, the address bar, and Back and Forward belong to the host. What Signage owns, and what
 * this file proves, is that the page the host reports is the page that renders; that moving between
 * pages never remounts the module or throws away what it loaded; and that Signage draws no
 * navigation of its own. The fake navigation is built from Signage's real manifest, so a page that
 * is not declared cannot be reached here either.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;

async function settle(): Promise<void> {
  for (let index = 0; index < 8; index += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function render(host: FakeHost): Promise<void> {
  await act(async () => {
    root.render(<SignageDashboard context={host.context} />);
  });
  await settle();
}

async function move(action: () => void): Promise<void> {
  await act(async () => {
    action();
  });
  await settle();
}

const GROUP = {
  channels: [{ id: "chan-1", isDefault: true, key: "default", name: "Default" }],
  id: "group-1",
  name: "Main",
  playback: {
    activeTimelineId: "timeline-1",
    blackout: false,
    currentSelectionId: null,
    currentSlotId: null,
    deadlineAtMs: null,
    groupId: "group-1",
    pendingTimelineId: null,
    remainingMs: null,
    revision: 3,
    scheduledActivationAtMs: null,
    scheduledTimelineId: null,
    selectionRevision: 0,
    serverNowMs: 1_700_000_001_000,
    startedAtMs: null,
    staticAssetId: null,
    transport: "playing" as const,
  },
  revision: 1,
};

const TIMELINE = {
  description: null,
  eligibleFrom: null,
  eligibleUntil: null,
  id: "timeline-1",
  name: "Sunday morning",
  revision: 3,
  updatedAt: "2026-08-30T15:00:00.000Z",
};

function hostAt(
  navigation: FakeNavigation | null = createFakeNavigation(),
  options: { readonly permissions?: readonly string[] } = {},
): FakeHost {
  return createFakeHost({
    navigation,
    permissions: options.permissions ?? ["signage.view"],
    routes: [
      { method: "GET", path: "settings", respond: () => jsonResponse(FAKE_SETTINGS) },
      { method: "GET", path: "channel-groups", respond: () => jsonResponse({ groups: [GROUP] }) },
      { method: "GET", path: "timelines", respond: () => jsonResponse({ timelines: [TIMELINE] }) },
      { method: "GET", path: "images", respond: () => jsonResponse({ images: [] }) },
      { method: "GET", path: "viewers", respond: () => jsonResponse({ viewers: [] }) },
      { method: "GET", path: "providers", respond: () => jsonResponse({ providers: [] }) },
      {
        method: "GET",
        path: "playback/group-1",
        respond: () => jsonResponse({ current: null, history: [], snapshot: GROUP.playback }),
      },
    ],
  });
}

/** The screens, by the title of the panel each one is made of. */
const SCREEN_TITLES = {
  displays: "Screens and groups",
  images: "Image library",
  playback: "On screen now",
  timelines: "Your timelines",
} as const;

/** What the page itself is called: the same word the sidebar uses for it. */
const PAGE_TITLES = {
  displays: "Displays",
  images: "Images",
  playback: "Playback",
  timelines: "Timelines",
} as const;

function panelTitles(): string[] {
  return [...container.querySelectorAll(".ek-panel__title")].map(
    (title) => title.textContent ?? "",
  );
}

function expectOnlyScreen(screen: keyof typeof SCREEN_TITLES): void {
  const titles = panelTitles();
  expect(titles).toContain(SCREEN_TITLES[screen]);
  for (const [other, title] of Object.entries(SCREEN_TITLES)) {
    if (other !== screen) {
      expect(titles, `${other} is not on screen at ${screen}`).not.toContain(title);
    }
  }
}

beforeEach(() => {
  beginSteps();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await endSteps(() => root.unmount());
  container.remove();
});

describe("Page headings", () => {
  it("names each page as the sidebar does, so a person always knows where they are", async () => {
    const host = hostAt();
    await render(host);
    const navigation = host.navigation as FakeNavigation;
    const title = () => container.querySelector(".ek-page-header__title")?.textContent;

    expect(title()).toBe(PAGE_TITLES.playback);
    for (const page of SIGNAGE_DECLARED_PAGES) {
      await move(() => navigation.visit(page.path));
      expect(title()).toBe(PAGE_TITLES[page.id]);
      // A page that is not the landing view says what it is for, in plain words.
      expect(
        container.querySelector(".ek-page-header__description")?.textContent?.length,
      ).toBeGreaterThan(10);
    }
  });

  it("keeps the heading in place while a page loads, instead of replacing it with a spinner", async () => {
    const host = createFakeHost({
      permissions: ["signage.view"],
      routes: [
        { method: "GET", path: "settings", respond: () => new Promise<Response>(() => undefined) },
      ],
    });
    await act(async () => {
      root.render(<SignageDashboard context={host.context} />);
    });

    expect(container.querySelector(".ek-page-header__title")?.textContent).toBe("Playback");
    expect(container.querySelector(".signage-placeholder")).not.toBeNull();
  });
});

describe("Signage's landing view", () => {
  it("is Playback at the module root, with nothing to click first", async () => {
    const host = hostAt();
    await render(host);

    expectOnlyScreen("playback");
    expect(host.navigation?.location()).toEqual({ page: undefined, path: "" });
    // It is the live view, loaded: the operator sees playback, not an empty intermediate page.
    expect(container.textContent).toContain("Active: Sunday morning");
  });
});

describe("Signage's declared pages", () => {
  it.each(
    SIGNAGE_DECLARED_PAGES.map((page) => [page.id, page.path] as const),
  )("opens %s directly from its own address", async (id, path) => {
    // A deep link or a refresh: the module mounts already at the page, with no visit to the root.
    const host = hostAt(createFakeNavigation({ initialPath: path }));
    await render(host);

    expectOnlyScreen(id);
    expect(host.navigation?.location()).toEqual({ page: id, path });
    expect(host.navigation?.entries).toEqual([path]);
  });

  it("changes the screen when the sidebar moves the module, and back to the landing view", async () => {
    const host = hostAt();
    await render(host);
    const navigation = host.navigation as FakeNavigation;

    for (const page of SIGNAGE_DECLARED_PAGES) {
      await move(() => navigation.visit(page.path));
      expectOnlyScreen(page.id);
    }
    await move(() => navigation.visit(""));
    expectOnlyScreen("playback");
  });

  it("follows Back and Forward", async () => {
    const host = hostAt();
    await render(host);
    const navigation = host.navigation as FakeNavigation;

    await move(() => navigation.visit("timelines"));
    await move(() => navigation.visit("images"));
    expectOnlyScreen("images");

    await move(() => navigation.back());
    expectOnlyScreen("timelines");
    await move(() => navigation.back());
    expectOnlyScreen("playback");
    await move(() => navigation.forward());
    await move(() => navigation.forward());
    expectOnlyScreen("images");
  });

  it("respells a route beneath a page it has no detail view for, without adding a history entry", async () => {
    // The platform allows a module to own routes beneath a declared page. Signage has none, so it
    // corrects the entry in place: Back goes to where the person came from, not to the odd address.
    const host = hostAt(createFakeNavigation({ initialPath: "timelines/anything" }));
    await render(host);

    expectOnlyScreen("timelines");
    expect(host.navigation?.entries).toEqual(["timelines"]);
    expect(host.navigation?.index).toBe(0);
  });

  it("refuses to open a page it does not declare, as the platform does", async () => {
    const navigation = createFakeNavigation();

    expect(() => navigation.navigate("announcements")).toThrow(/does not declare/u);
    expect(() => navigation.navigate("playback")).toThrow(/does not declare/u);
    // Providers is not a page any more: its health is a closed section of Displays.
    expect(() => navigation.navigate("providers")).toThrow(/does not declare/u);
  });
});

describe("Moving between pages", () => {
  it("never remounts the module or reloads what it already knows", async () => {
    const host = hostAt();
    await render(host);
    const navigation = host.navigation as FakeNavigation;
    const workspace = container.querySelector(".signage-workspace");
    const header = container.querySelector(".ek-page-header");
    expect(workspace).not.toBeNull();
    // Settings are read once, by the module itself. (A panel quietly re-reads its own lists when it
    // opens, by design; only a remount would read Signage's settings again.)
    const settingsLoads = () =>
      host.requests.filter((request) => request.path === "settings").length;
    expect(settingsLoads()).toBe(1);

    for (const path of ["timelines", "images", "displays", ""]) {
      await move(() => navigation.visit(path));
    }

    // The same DOM nodes: React reused them rather than building new ones. A remount would have built
    // fresh nodes and asked the server for Signage's settings again.
    expect(container.querySelector(".signage-workspace")).toBe(workspace);
    expect(container.querySelector(".ek-page-header")).toBe(header);
    expect(settingsLoads()).toBe(1);
  });

  it("keeps a shared resource across pages, so a revisited page starts from what is known", async () => {
    const host = hostAt();
    await render(host);
    const navigation = host.navigation as FakeNavigation;

    await move(() => navigation.visit("timelines"));
    expect(container.textContent).toContain("Sunday morning");
    await move(() => navigation.visit("images"));
    await move(() => navigation.visit("timelines"));

    // On screen at once, from the cache, rather than behind a loading state.
    expect(container.textContent).toContain("Sunday morning");
    expect(container.textContent).not.toContain("Loading");
  });
});

describe("Signage draws no navigation of its own", () => {
  it("has no tab strip on any page, and no second Settings or navigation system", async () => {
    const host = hostAt(createFakeNavigation({ settings: true }));
    await render(host);
    const navigation = host.navigation as FakeNavigation;

    for (const path of ["", ...SIGNAGE_DECLARED_PAGES.map((page) => page.path)]) {
      await move(() => navigation.visit(path));
      expect(container.querySelector("[role='tablist']")).toBeNull();
      expect(container.querySelector("[role='tab']")).toBeNull();
      expect(container.querySelector("nav")).toBeNull();
      expect(container.querySelector("[role='navigation']")).toBeNull();
      // The module's Settings link is Core's, in the focused sidebar. Signage offers none of its own.
      expect(
        [...container.querySelectorAll("a, button")].some((control) =>
          /settings/iu.test(control.textContent ?? ""),
        ),
      ).toBe(false);
    }
  });

  it("does not touch the address bar or history itself", async () => {
    const before = { href: globalThis.location.href, length: globalThis.history.length };
    const host = hostAt();
    await render(host);
    const navigation = host.navigation as FakeNavigation;

    await move(() => navigation.visit("displays"));
    await move(() => navigation.visit(""));

    expect({ href: globalThis.location.href, length: globalThis.history.length }).toEqual(before);
  });
});

describe("Activating a timeline", () => {
  it("returns to the landing view, where playback now shows it", async () => {
    const activations: string[] = [];
    const host = createFakeHost({
      navigation: createFakeNavigation({ initialPath: "timelines" }),
      permissions: ["signage.view", "signage.playback.control"],
      routes: [
        { method: "GET", path: "settings", respond: () => jsonResponse(FAKE_SETTINGS) },
        {
          method: "GET",
          path: "channel-groups",
          respond: () =>
            jsonResponse({
              groups: [{ ...GROUP, playback: { ...GROUP.playback, activeTimelineId: null } }],
            }),
        },
        {
          method: "GET",
          path: "timelines",
          respond: () => jsonResponse({ timelines: [TIMELINE] }),
        },
        {
          method: "GET",
          path: "playback/group-1",
          respond: () => jsonResponse({ current: null, history: [], snapshot: GROUP.playback }),
        },
        {
          method: "POST",
          path: "playback/group-1/activate",
          respond: ({ init }) => {
            activations.push(String(init?.body));
            return jsonResponse({ snapshot: GROUP.playback });
          },
        },
      ],
    });
    await render(host);
    expectOnlyScreen("timelines");

    const activate = [...container.querySelectorAll("button")].find(
      (candidate) => candidate.textContent?.trim() === "Activate",
    );
    await move(() => (activate as HTMLElement).click());

    expect(activations).toHaveLength(1);
    expectOnlyScreen("playback");
    expect(host.navigation?.location().path).toBe("");
    // A new history entry: Back returns to Timelines, where the person was.
    expect(host.navigation?.entries).toEqual(["timelines", ""]);
  });
});

describe("Hosts and permissions", () => {
  it("shows the landing view alone on a host with no addressable pages", async () => {
    const host = hostAt(null);
    await render(host);

    expectOnlyScreen("playback");
    expect(container.querySelector("[role='tablist']")).toBeNull();
  });

  it("keeps the denied state, and asks for nothing, wherever the module is", async () => {
    const host = hostAt(createFakeNavigation({ initialPath: "images" }), { permissions: [] });
    await render(host);

    expect(container.textContent).toContain("No access to Signage");
    expect(host.requests).toEqual([]);
  });

  it("keeps the loading failure on the page it belongs to", async () => {
    const host = createFakeHost({
      navigation: createFakeNavigation({ initialPath: "timelines" }),
      permissions: ["signage.view"],
      routes: [
        {
          method: "GET",
          path: "settings",
          respond: () => jsonResponse({ code: "SIGNAGE_OPERATION_FAILED", message: "Nope." }, 500),
        },
      ],
    });
    await render(host);

    expect(container.textContent).toContain("Signage could not load this");
    expect(container.textContent).toContain("Nope.");
  });
});
