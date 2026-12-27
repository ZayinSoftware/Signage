// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseSlideLength } from "../../src/ui/panels/TimelinesPanel.js";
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
 * The timeline screens as a volunteer meets them: a list whose buttons line up, a name that can be
 * changed, a new timeline made with one question, and an editor with two plain actions — Add images
 * and Add rotation — instead of providers, sources and slots.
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

function labelled(label: string): HTMLButtonElement | undefined {
  return container.querySelector(`button[aria-label="${label}"]`) as HTMLButtonElement | undefined;
}

async function mount(host: FakeHost): Promise<void> {
  await act(async () => {
    root.render(<SignageDashboard context={host.context} />);
  });
  await settle();
}

const NATIVE = "signage.native-images";
const WRITE = ["signage.view", "signage.timelines.manage", "signage.playback.control"];

const SNAPSHOT = {
  activeTimelineId: "timeline-1",
  blackout: false,
  currentSelectionId: null,
  currentSlotId: null,
  deadlineAtMs: null,
  groupId: "group-1",
  pendingTimelineId: null,
  remainingMs: null,
  revision: 2,
  scheduledActivationAtMs: null,
  scheduledTimelineId: null,
  selectionRevision: null,
  serverNowMs: 1_700_000_000_000,
  startedAtMs: null,
  staticAssetId: null,
  transport: "playing",
};

const GROUP = {
  channels: [{ id: "chan-1", isDefault: true, key: "default", name: "Default" }],
  id: "group-1",
  name: "Main",
  playback: SNAPSHOT,
  revision: 1,
};

function timeline(id: string, name: string) {
  return {
    description: null,
    eligibleFrom: null,
    eligibleUntil: null,
    id,
    name,
    revision: 1,
    updatedAt: "2026-10-01T15:00:00.000Z",
  };
}

function image(id: string, displayName: string, folderId: string | null = null) {
  return {
    folderId,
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

function slot(id: string, position: number, itemId: string) {
  return {
    durationOverrideMs: null,
    eligibleFrom: null,
    eligibleUntil: null,
    enabled: true,
    id,
    itemId,
    kind: "pinned-item" as const,
    position,
    presentation: {
      backgroundColor: null,
      backgroundDarkened: null,
      backgroundMode: null,
      blurPixels: null,
      foregroundShadow: null,
    },
    providerId: NATIVE,
    sourceId: null,
  };
}

const NATIVE_PROVIDER = {
  consecutiveFailures: 0,
  contractVersion: "1.0.0",
  defaultDurationMs: 7000,
  displayName: null,
  lastFailureAt: null,
  lastFailureCode: null,
  lastSuccessAt: null,
  providerId: NATIVE,
  providerVersion: "1.0.0",
  registeredAt: "2026-10-01T14:00:00.000Z",
  renderer: { contributionId: "signage.native-image", contributionVersion: "1.0.0" },
};

const ANNOUNCEMENTS_PROVIDER = {
  ...NATIVE_PROVIDER,
  defaultDurationMs: 12_000,
  displayName: "Announcements" as string | null,
  providerId: "announcements",
  renderer: { contributionId: "announcements.slide", contributionVersion: "1.0.0" },
};

/** A small stateful backend for one timeline, so what the editor sends is what a later read returns. */
function backend(
  options: {
    images?: readonly ReturnType<typeof image>[];
    slots?: unknown[];
    folders?: { id: string; imageCount: number; name: string }[];
    providers?: readonly (typeof ANNOUNCEMENTS_PROVIDER)[];
  } = {},
) {
  const images = options.images ?? [
    image("img-1", "Welcome"),
    image("img-2", "Offering"),
    image("img-3", "Giving"),
  ];
  const slots: unknown[] = options.slots ?? [];
  const sources: { id: string; label: string; providerId: string; sourceId: string }[] = [];
  let name = "Sunday";
  const sent: { method: string; path: string; body: unknown }[] = [];
  const detail = () => ({ slots, sources, timeline: timeline("timeline-1", name) });
  const routes: FakeHostRoute[] = [
    { method: "GET", path: "settings", respond: () => jsonResponse(FAKE_SETTINGS) },
    { method: "GET", path: "channel-groups", respond: () => jsonResponse({ groups: [GROUP] }) },
    {
      method: "GET",
      path: "timelines",
      respond: () =>
        jsonResponse({
          timelines: [timeline("timeline-1", name), timeline("timeline-2", "Easter")],
        }),
    },
    {
      method: "GET",
      path: "providers",
      respond: () => jsonResponse({ providers: [NATIVE_PROVIDER, ...(options.providers ?? [])] }),
    },
    {
      method: "GET",
      path: "providers/announcements/sources",
      respond: () =>
        jsonResponse({
          sources: [
            {
              description: "Everything published now, in order",
              id: "active",
              label: "Current announcements",
            },
          ],
        }),
    },
    { method: "GET", path: "images", respond: () => jsonResponse({ images }) },
    {
      method: "GET",
      path: "image-folders",
      respond: () =>
        jsonResponse({
          folders: (options.folders ?? []).map((folder) => ({
            ...folder,
            createdAt: "2026-10-01T10:00:00.000Z",
          })),
        }),
    },
    {
      method: "GET",
      path: `providers/${NATIVE}/sources`,
      respond: () => jsonResponse({ sources: [{ id: "all", label: "All Signage images" }] }),
    },
    { method: "GET", path: "timelines/timeline-1", respond: () => jsonResponse(detail()) },
    {
      method: "GET",
      path: "playback/group-1",
      respond: () => jsonResponse({ current: null, history: [], snapshot: SNAPSHOT }),
    },
    {
      method: "PATCH",
      path: "timelines/timeline-1",
      respond: ({ init }) => {
        const body = JSON.parse(String(init?.body)) as { name: string };
        sent.push({ body, method: "PATCH", path: "timelines/timeline-1" });
        name = body.name;
        return jsonResponse(detail());
      },
    },
    {
      method: "POST",
      path: "timelines/timeline-1/sources",
      respond: ({ init }) => {
        const body = JSON.parse(String(init?.body)) as {
          label: string;
          providerId: string;
          sourceId: string;
        };
        sent.push({ body, method: "POST", path: "timelines/timeline-1/sources" });
        sources.push({ id: `source-${sources.length + 1}`, ...body });
        return jsonResponse(detail(), 201);
      },
    },
    {
      method: "POST",
      path: "timelines/timeline-1/slots",
      respond: ({ init }) => {
        const body = JSON.parse(String(init?.body)) as { itemId?: string; sourceId?: string };
        sent.push({ body, method: "POST", path: "timelines/timeline-1/slots" });
        slots.push(
          body.sourceId === undefined
            ? slot(`slot-${slots.length + 1}`, slots.length, body.itemId ?? "")
            : {
                ...slot(`slot-${slots.length + 1}`, slots.length, ""),
                itemId: null,
                kind: "provider-source",
                providerId: null,
                sourceId: body.sourceId,
              },
        );
        return jsonResponse(detail(), 201);
      },
    },
    {
      method: "PATCH",
      path: /^timelines\/timeline-1\/slots\//u,
      respond: ({ init, path }) => {
        sent.push({ body: JSON.parse(String(init?.body)), method: "PATCH", path });
        return jsonResponse(detail());
      },
    },
  ];
  return { routes, sent, slots, sources };
}

async function open(host: FakeHost): Promise<void> {
  await mount(host);
  await click(labelled("Edit Sunday"));
}

describe("The timeline list", () => {
  it("gives every row the same two buttons, so Edit lines up whether or not a timeline is playing", async () => {
    const server = backend();
    const host = createFakeHost({
      navigation: createFakeNavigation({ initialPath: "timelines" }),
      permissions: WRITE,
      routes: server.routes,
    });
    await mount(host);

    const rows = [...container.querySelectorAll(".signage-timeline-row")];
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      const buttons = [...row.querySelectorAll("button")];
      expect(buttons.map((candidate) => candidate.textContent?.trim())).toHaveLength(2);
      // The same sized control in both slots, playing or not: the geometry is the class's, not the
      // label's ("Active" and "Activate" are different lengths).
      expect(
        buttons.every((candidate) => candidate.classList.contains("signage-action-button")),
      ).toBe(true);
    }
    // Which timeline is playing is still unmistakable: a badge, a marked row, and a disabled button.
    const playing = rows.find((row) => row.getAttribute("data-active") === "true");
    expect(playing?.textContent).toContain("Active in Main");
    expect(labelled("Active Sunday")?.disabled).toBe(true);
    expect(labelled("Activate Easter")?.disabled).toBe(false);
  });

  it("uses no browser dropdown anywhere on the page, and no pop-up list for a slide's length", async () => {
    const server = backend({ slots: [slot("slot-1", 0, "img-1")] });
    const host = createFakeHost({
      navigation: createFakeNavigation({ initialPath: "timelines" }),
      permissions: WRITE,
      routes: server.routes,
    });
    await open(host);

    expect(container.querySelector("select")).toBeNull();
    // A slide's length is a box to type in: nothing opens, so nothing can scroll or be clipped.
    expect(container.querySelector(".signage-slot .ek-select-menu")).toBeNull();
    expect(container.querySelector(".signage-slot input[type='number']")).not.toBeNull();
  });
});

describe("Making and renaming a timeline", () => {
  it("makes a new timeline with one question, and opens it ready for slides", async () => {
    const created: unknown[] = [];
    const server = backend();
    const host = createFakeHost({
      navigation: createFakeNavigation({ initialPath: "timelines" }),
      permissions: WRITE,
      routes: [
        {
          method: "POST",
          path: "timelines",
          respond: ({ init }) => {
            created.push(JSON.parse(String(init?.body)));
            return jsonResponse(
              { slots: [], sources: [], timeline: timeline("timeline-1", "Youth") },
              201,
            );
          },
        },
        ...server.routes,
      ],
    });
    await mount(host);

    // No permanent form on the page: just the button.
    expect(container.querySelector(".signage-inline-form")).toBeNull();
    await click(button("New timeline"));
    const dialog = container.querySelector("[data-testid='signage-new-timeline-dialog']");
    await type(dialog?.querySelector("input") as HTMLInputElement, "Youth");
    await click(button("Create timeline", dialog ?? container));

    expect(created).toEqual([{ name: "Youth" }]);
    expect(container.querySelector("[data-testid='signage-new-timeline-dialog']")).toBeNull();
    // Opened for editing straight away, and said so.
    expect(container.querySelector("[data-testid='signage-timeline-editor']")).not.toBeNull();
    expect(container.textContent).toContain('Timeline "Youth" created');
  });

  it("renames an existing timeline from its editor, and the list shows the new name", async () => {
    const server = backend();
    const host = createFakeHost({
      navigation: createFakeNavigation({ initialPath: "timelines" }),
      permissions: WRITE,
      routes: server.routes,
    });
    await open(host);

    await click(button("Rename"));
    const field = container.querySelector(".signage-rename input") as HTMLInputElement;
    expect(field.value).toBe("Sunday");
    await type(field, "Sunday service");
    await click(button("Save"));

    expect(server.sent).toEqual([
      { body: { name: "Sunday service" }, method: "PATCH", path: "timelines/timeline-1" },
    ]);
    expect(container.querySelector(".signage-timeline-row__name")?.textContent).toBe(
      "Sunday service",
    );
    expect(container.querySelector(".signage-rename")).toBeNull();
  });
});

describe("Adding images", () => {
  async function openPicker(host: FakeHost): Promise<Element> {
    await open(host);
    await click(container.querySelector("[data-testid='signage-add-images']"));
    const dialog = container.querySelector("[data-testid='signage-add-images-dialog']");
    if (!dialog) {
      throw new Error("The Add images dialog did not open.");
    }
    return dialog;
  }
  const tick = (dialog: Element, name: string): HTMLInputElement =>
    [...dialog.querySelectorAll("label.ek-checkbox")]
      .find((label) => label.textContent?.includes(name))
      ?.querySelector("input") as HTMLInputElement;

  it("is the default action, and adds several pictures at once in the order they were ticked", async () => {
    const server = backend();
    const host = createFakeHost({
      navigation: createFakeNavigation({ initialPath: "timelines" }),
      permissions: WRITE,
      routes: server.routes,
    });
    const dialog = await openPicker(host);

    await click(tick(dialog, "Giving"));
    await click(tick(dialog, "Welcome"));
    expect(button("Add 2 images", dialog)).toBeDefined();
    await click(button("Add 2 images", dialog));

    expect(server.sent.map((entry) => entry.body)).toEqual([
      { itemId: "img-3", providerId: NATIVE },
      { itemId: "img-1", providerId: NATIVE },
    ]);
    expect(container.querySelector("[data-testid='signage-add-images-dialog']")).toBeNull();
    // They are now the saved order, shown in the slide list behind the dialog.
    const names = [...container.querySelectorAll(".signage-slot__name")].map(
      (node) => node.textContent,
    );
    expect(names).toEqual(["Giving", "Welcome"]);
  });

  it("offers every image in a long library, and narrows it by name", async () => {
    const many = Array.from({ length: 45 }, (_, index) =>
      image(
        `img-${String(index + 1).padStart(2, "0")}`,
        `Slide ${String(index + 1).padStart(2, "0")}`,
      ),
    );
    const server = backend({ images: many });
    const host = createFakeHost({
      navigation: createFakeNavigation({ initialPath: "timelines" }),
      permissions: WRITE,
      routes: server.routes,
    });
    const dialog = await openPicker(host);

    expect(dialog.querySelectorAll("li.signage-pick__tile")).toHaveLength(45);
    await type(dialog.querySelector("input[type='search']") as HTMLInputElement, "slide 4");
    expect(dialog.querySelectorAll("li.signage-pick__tile")).toHaveLength(6);

    // "Select all" means the pictures showing, not the whole library.
    await click(button("Select all 6", dialog));
    expect(button("Add 6 images", dialog)).toBeDefined();
  });

  it("narrows the library by folder when there are folders, and not otherwise", async () => {
    const withFolders = backend({
      folders: [{ id: "folder-1", imageCount: 1, name: "Easter" }],
      images: [
        image("img-1", "Welcome"),
        image("img-2", "Egg hunt", "folder-1"),
        image("img-3", "Giving"),
      ],
    });
    const host = createFakeHost({
      navigation: createFakeNavigation({ initialPath: "timelines" }),
      permissions: WRITE,
      routes: withFolders.routes,
    });
    const dialog = await openPicker(host);
    expect(dialog.querySelectorAll("li.signage-pick__tile")).toHaveLength(3);

    const field = dialog.querySelector(".signage-pick__folder") as Element;
    await click(field.querySelector("button[role='combobox']"));
    await click(
      [...field.querySelectorAll("[role='option']")].find((option) =>
        option.textContent?.trim().startsWith("Easter"),
      ),
    );
    expect(
      [...dialog.querySelectorAll(".signage-pick__name")].map((name) => name.textContent),
    ).toEqual(["Egg hunt"]);
  });

  it("offers no folder choice when there are no folders", async () => {
    const host = createFakeHost({
      navigation: createFakeNavigation({ initialPath: "timelines" }),
      permissions: WRITE,
      routes: backend().routes,
    });
    const dialog = await openPicker(host);
    expect(dialog.querySelector(".signage-pick__folder")).toBeNull();
  });

  it("marks a picture already in the timeline, and says plainly that choosing it again repeats it", async () => {
    const server = backend({ slots: [slot("slot-1", 0, "img-2")] });
    const host = createFakeHost({
      navigation: createFakeNavigation({ initialPath: "timelines" }),
      permissions: WRITE,
      routes: server.routes,
    });
    const dialog = await openPicker(host);

    const tile = [...dialog.querySelectorAll("li.signage-pick__tile")].find((entry) =>
      entry.textContent?.includes("Offering"),
    );
    expect(tile?.textContent).toContain("Already in this timeline");
    expect(dialog.textContent).not.toContain("will be added again");

    await click(tick(dialog, "Offering"));
    expect(dialog.textContent).toContain("already in this timeline");
    expect(dialog.textContent).toContain("play twice per loop");
    await click(button("Add 1 image", dialog));
    expect(server.slots).toHaveLength(2);
  });

  it("changes nothing until Add is pressed, and Cancel leaves the timeline as it was", async () => {
    const server = backend();
    const host = createFakeHost({
      navigation: createFakeNavigation({ initialPath: "timelines" }),
      permissions: WRITE,
      routes: server.routes,
    });
    const dialog = await openPicker(host);
    await click(tick(dialog, "Welcome"));
    await click(button("Cancel", dialog));

    expect(server.sent).toEqual([]);
    expect(container.querySelector("[data-testid='signage-add-images-dialog']")).toBeNull();
    expect(container.textContent).toContain("This timeline has no slides");
  });
});

describe("Adding a rotation", () => {
  it("is one action: the rotation is created and takes its slot without a second step", async () => {
    const server = backend();
    const host = createFakeHost({
      navigation: createFakeNavigation({ initialPath: "timelines" }),
      permissions: WRITE,
      routes: server.routes,
    });
    await open(host);

    await click(container.querySelector("[data-testid='signage-add-rotation']"));

    expect(server.sent.map((entry) => `${entry.method} ${entry.path}`)).toEqual([
      "POST timelines/timeline-1/sources",
      "POST timelines/timeline-1/slots",
    ]);
    expect(server.sent[1]?.body).toEqual({ sourceId: "source-1" });
    const row = container.querySelector(".signage-slot");
    expect(row?.textContent).toContain("All Signage images");
    expect(row?.textContent).toContain("Rotation");
  });

  it("reuses the rotation a timeline already has, so a second one is just another turn of it", async () => {
    const server = backend();
    const host = createFakeHost({
      navigation: createFakeNavigation({ initialPath: "timelines" }),
      permissions: WRITE,
      routes: server.routes,
    });
    await open(host);
    const addRotation = container.querySelector("[data-testid='signage-add-rotation']");
    await click(addRotation);
    await click(addRotation);

    expect(server.sources).toHaveLength(1);
    expect(server.slots).toHaveLength(2);
    expect(server.sent.filter((entry) => entry.path.endsWith("/sources"))).toHaveLength(1);
  });

  it("can sit among fixed pictures, and says in plain words what it does", async () => {
    const server = backend({ slots: [slot("slot-1", 0, "img-1")] });
    const host = createFakeHost({
      navigation: createFakeNavigation({ initialPath: "timelines" }),
      permissions: WRITE,
      routes: server.routes,
    });
    await open(host);
    await click(container.querySelector("[data-testid='signage-add-rotation']"));

    const kinds = [...container.querySelectorAll(".signage-slot")].map((row) =>
      row.textContent?.includes("Rotation") ? "rotation" : "picture",
    );
    expect(kinds).toEqual(["picture", "rotation"]);
    expect(container.textContent).toContain(
      "a different picture from your whole library each time its turn comes round",
    );
    // None of the machinery's vocabulary is on the page.
    expect(container.textContent).not.toMatch(/provider|source|content key/iu);
  });
});

describe("Slides from another module", () => {
  const itemSlot = { ...slot("slot-2", 1, "a-1"), providerId: "announcements" };

  /** Opens the editor on a library rotation, one from Announcements, and one Announcements item. */
  async function openMixed(
    options: {
      readonly permissions?: readonly string[];
      readonly providers?: readonly (typeof ANNOUNCEMENTS_PROVIDER)[];
    } = {},
  ): Promise<readonly Element[]> {
    const server = backend({
      providers: options.providers ?? [ANNOUNCEMENTS_PROVIDER],
      slots: [
        { ...slot("slot-0", 0, ""), ...rotationOf("library") },
        { ...slot("slot-1", 1, ""), ...rotationOf("announcements") },
        itemSlot,
      ],
    });
    server.sources.push(
      { id: "library", label: "All Signage images", providerId: NATIVE, sourceId: "all" },
      {
        id: "announcements",
        label: "Current announcements",
        providerId: "announcements",
        sourceId: "active",
      },
    );
    const host = createFakeHost({
      navigation: createFakeNavigation({ initialPath: "timelines" }),
      permissions: [...(options.permissions ?? WRITE)],
      routes: server.routes,
    });
    await mount(host);
    await click(labelled("Edit Sunday") ?? labelled("View Sunday"));
    return [...container.querySelectorAll(".signage-slot")];
  }

  function rotationOf(sourceId: string) {
    return { itemId: null, kind: "provider-source" as const, providerId: null, sourceId };
  }

  it("say which module they are from, and never that they are pictures from the library", async () => {
    const [library, rotation, item] = await openMixed();

    expect(library?.textContent).toContain("A different picture from the library each turn");
    expect(rotation?.textContent).toContain("From Announcements");
    expect(rotation?.textContent).not.toMatch(/picture|library/iu);
    expect(item?.textContent).toContain("From Announcements");
    expect(item?.textContent).not.toContain("Fixed picture");
  });

  it("show the length their own module gives them, which is what plays", async () => {
    const hints = (await openMixed()).map(
      (row) => (row.querySelector(".signage-slot__length-input") as HTMLInputElement).placeholder,
    );

    expect(hints).toEqual(["7", "12", "12"]);
  });

  it("show that length to someone who can only look, too", async () => {
    const rows = await openMixed({ permissions: ["signage.view"] });

    expect(rows[0]?.textContent).toContain("Shown for 7s (the default)");
    expect(rows[1]?.textContent).toContain("Shown for 12s (the default)");
  });

  it("fall back to the module's id and the image length when it is not running, as playback does", async () => {
    const [, rotation] = await openMixed({ providers: [] });

    expect(rotation?.textContent).toContain("From announcements");
    expect(
      rotation?.querySelector(".signage-slot__length-input")?.getAttribute("placeholder"),
    ).toBe("7");
  });

  it("are offered by name when there is a choice of rotations, with what each one shows", async () => {
    await openMixed();
    expect(container.textContent).toContain("from your library or another module");

    await click(container.querySelector("[data-testid='signage-add-rotation']"));

    const offers = [...document.querySelectorAll(".signage-picker__item")].map(
      (offer) => offer.textContent,
    );
    expect(offers).toHaveLength(2);
    expect(offers[1]).toContain("Current announcements · Announcements");
    expect(offers[1]).toContain("Everything published now, in order");
  });
});

function lengthBox(): HTMLInputElement {
  return container.querySelector(".signage-slot__length-input") as HTMLInputElement;
}

async function press(input: HTMLInputElement, key: string): Promise<void> {
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key }));
  });
  await settle();
}

async function leave(input: HTMLInputElement): Promise<void> {
  await act(async () => {
    input.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
  });
  await settle();
}

describe("Parsing a slide length", () => {
  it("treats an empty box as the default, and a typed number as seconds", () => {
    expect(parseSlideLength("")).toEqual({ milliseconds: null, ok: true });
    expect(parseSlideLength("  ")).toEqual({ milliseconds: null, ok: true });
    expect(parseSlideLength("7")).toEqual({ milliseconds: 7000, ok: true });
    expect(parseSlideLength("12,5")).toEqual({ milliseconds: 12500, ok: true });
  });

  it("refuses what the server would, in words, before asking it", () => {
    for (const text of ["0", "0.5", "3601", "abc"]) {
      expect(parseSlideLength(text).ok).toBe(false);
    }
    expect(parseSlideLength("1")).toEqual({ milliseconds: 1000, ok: true });
    expect(parseSlideLength("3600")).toEqual({ milliseconds: 3_600_000, ok: true });
  });
});

describe("Slide length", () => {
  async function mountSlide(durationOverrideMs: number | null) {
    const server = backend({ slots: [{ ...slot("slot-1", 0, "img-1"), durationOverrideMs }] });
    const host = createFakeHost({
      navigation: createFakeNavigation({ initialPath: "timelines" }),
      permissions: WRITE,
      routes: server.routes,
    });
    await open(host);
    return server;
  }

  it("is one box, empty with the default as its hint, so the default and 7 seconds are never two options", async () => {
    await mountSlide(null);

    expect(lengthBox().value).toBe("");
    expect(lengthBox().placeholder).toBe("7");
    expect(container.querySelector(".signage-slot__length-unit")?.textContent).toBe(
      "s, the default",
    );
    expect(button("Use default")).toBeUndefined();
    expect(lengthBox().getAttribute("aria-label")).toContain("is shown for");
    expect(container.querySelector("label[for]")?.textContent).toBeDefined();
  });

  it("keeps an unusual saved length exactly, and offers the way back to the default", async () => {
    const server = await mountSlide(12500);

    expect(lengthBox().value).toBe("12.5");
    await click(container.querySelector("button[aria-label^='Use the default length']"));
    expect(server.sent.at(-1)).toMatchObject({
      body: { durationOverrideMs: null },
      method: "PATCH",
    });
  });

  it("saves on Enter, and on leaving the box, as milliseconds, without touching the default", async () => {
    const server = await mountSlide(null);

    await type(lengthBox(), "10");
    await press(lengthBox(), "Enter");
    expect(server.sent.at(-1)).toMatchObject({
      body: { durationOverrideMs: 10_000 },
      method: "PATCH",
    });

    const before = server.sent.length;
    await type(lengthBox(), "15");
    await leave(lengthBox());
    expect(server.sent.length).toBeGreaterThan(before);
    expect(server.sent.at(-1)).toMatchObject({ body: { durationOverrideMs: 15_000 } });
  });

  it("can be an explicit length equal to the default, which is not the same as following it", async () => {
    const server = await mountSlide(null);

    await type(lengthBox(), "7");
    await press(lengthBox(), "Enter");
    expect(server.sent.at(-1)).toMatchObject({ body: { durationOverrideMs: 7000 } });
  });

  it("puts back what was saved on Escape, and says why on a length that cannot be used", async () => {
    const server = await mountSlide(null);
    const before = server.sent.length;

    await type(lengthBox(), "20");
    await press(lengthBox(), "Escape");
    expect(lengthBox().value).toBe("");
    expect(server.sent.length).toBe(before);

    await type(lengthBox(), "99999");
    await press(lengthBox(), "Enter");
    expect(server.sent.length).toBe(before);
    expect(container.querySelector(".signage-slot__length-problem")?.textContent).toContain(
      "Choose between 1 second and 60 minutes.",
    );
    expect(lengthBox().getAttribute("aria-invalid")).toBe("true");
  });
});

describe("Typography and notices", () => {
  it("raises no pop-up toast, and keeps everything under the shared root that carries the typeface", async () => {
    const server = backend();
    const host = createFakeHost({
      navigation: createFakeNavigation({ initialPath: "timelines" }),
      permissions: WRITE,
      routes: server.routes,
    });
    await open(host);
    await click(button("Rename"));
    await click(button("Save"));
    await click(container.querySelector("[data-testid='signage-add-rotation']"));

    // The module's isolated root inherits nothing from the Dashboard, whose own text is the browser's
    // serif; the shared `.ek-root` rule is what gives a tree the design system's typeface. Nothing in
    // Signage floats over the Dashboard's own chrome any more: results are announced to assistive
    // technology and shown where they happened.
    expect(container.querySelector(".ek-toast-region")).toBeNull();
    expect(container.querySelector(".ek-toast")).toBeNull();
    expect(container.querySelector(".signage-page")?.closest(".ek-root")).not.toBeNull();
    const status = container.querySelector("[data-testid='signage-status']");
    expect(status?.getAttribute("role")).toBe("status");
    expect(status?.closest(".ek-root")).not.toBeNull();
    expect(status?.textContent).toMatch(/^Added a rotation: /u);
  });
});
