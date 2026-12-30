// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { arrangeImages } from "../../src/ui/panels/ImagesPanel.js";
import { SignageDashboard } from "../../src/ui/SignageDashboard.js";
import type { ImageRecord } from "../../src/ui/types.js";
import {
  createFakeHost,
  createFakeNavigation,
  FAKE_SETTINGS,
  type FakeHostRoute,
  jsonResponse,
} from "./support/fake-host.js";

/**
 * The image library: every card the same shape however long its name or tall its picture, and a way
 * to find and order what is in it.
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

function picture(
  id: string,
  displayName: string,
  createdAt: string,
  width = 1920,
  height = 1080,
): ImageRecord {
  return {
    byteSize: 1000,
    contentSha256: "0".repeat(64),
    contentType: "image/png",
    createdAt,
    displayName,
    expiresAt: null,
    folderId: null,
    height,
    id,
    originalFilename: displayName,
    renditions: [
      {
        expiresAt: "2026-10-02T15:00:00.000Z",
        height: Math.round(height / 12),
        kind: "thumbnail",
        url: `https://storage.example.test/${id}.png`,
        width: Math.round(width / 12),
      },
    ],
    status: "ready",
    width,
  };
}

const LONG = "Volunteers Needed for the Sunday Morning Children's Ministry and Nursery Team.png";
const LIBRARY = [
  picture("a", "Welcome.png", "2026-10-01T10:00:00.000Z"),
  picture("b", LONG, "2026-10-03T10:00:00.000Z", 1080, 1600),
  picture("c", "Verse 10.png", "2026-10-02T10:00:00.000Z", 1600, 1200),
  picture("d", "Verse 2.png", "2026-10-04T10:00:00.000Z", 3840, 800),
];

function host() {
  return createFakeHost({
    navigation: createFakeNavigation({ initialPath: "images" }),
    permissions: ["signage.view", "signage.assets.manage"],
    routes: [
      { method: "GET", path: "settings", respond: () => jsonResponse(FAKE_SETTINGS) },
      { method: "GET", path: "images", respond: () => jsonResponse({ images: LIBRARY }) },
    ],
  });
}

async function mount(): Promise<void> {
  const fake = host();
  await act(async () => {
    root.render(<SignageDashboard context={fake.context} />);
  });
  await settle();
}

describe("arranging the library", () => {
  it("filters by any part of a name, ignoring case", () => {
    expect(arrangeImages(LIBRARY, "verse", "name").map((image) => image.id)).toEqual(["d", "c"]);
    expect(arrangeImages(LIBRARY, "  NURSERY ", "name").map((image) => image.id)).toEqual(["b"]);
    expect(arrangeImages(LIBRARY, "nothing like this", "name")).toEqual([]);
  });

  it("orders newest or oldest first, and by name with numbers in numeric order", () => {
    const ids = (sort: Parameters<typeof arrangeImages>[2]) =>
      arrangeImages(LIBRARY, "", sort).map((image) => image.id);
    expect(ids("newest")).toEqual(["d", "b", "c", "a"]);
    expect(ids("oldest")).toEqual(["a", "c", "b", "d"]);
    expect(ids("name")).toEqual(["d", "c", "b", "a"]);
    // "Verse 2" before "Verse 10", as a person counts.
    expect(arrangeImages(LIBRARY, "verse", "name").map((image) => image.displayName)).toEqual([
      "Verse 2.png",
      "Verse 10.png",
    ]);
    expect(arrangeImages(LIBRARY, "verse", "name-desc").map((image) => image.displayName)).toEqual([
      "Verse 10.png",
      "Verse 2.png",
    ]);
  });

  it("does not reorder the list it was given", () => {
    const before = LIBRARY.map((image) => image.id);
    arrangeImages(LIBRARY, "", "name");
    expect(LIBRARY.map((image) => image.id)).toEqual(before);
  });
});

describe("the library cards", () => {
  it("are one shape: a frame, a name, and the same two actions, whatever the picture or name", async () => {
    await mount();

    const cards = [...container.querySelectorAll(".signage-image")];
    expect(cards).toHaveLength(4);
    for (const card of cards) {
      expect(card.querySelectorAll(".signage-image__frame")).toHaveLength(1);
      expect(card.querySelectorAll(".signage-image__name")).toHaveLength(1);
      const actions = [
        ...card.querySelectorAll(
          ".signage-image__actions > button, .signage-image__actions > fieldset",
        ),
      ];
      expect(actions.map((node) => node.textContent?.trim())).toEqual(["Rename", "Delete"]);
      // The picture is fitted by CSS inside a fixed frame; it carries no size of its own to stretch.
      const thumbnail = card.querySelector("img");
      expect(thumbnail?.hasAttribute("width")).toBe(false);
      expect(thumbnail?.hasAttribute("height")).toBe(false);
    }
  });

  it("keep a long name to one line, with the whole name one hover away", async () => {
    await mount();

    const name = [...container.querySelectorAll(".signage-image__name")].find((node) =>
      node.textContent?.startsWith("Volunteers Needed"),
    );
    expect(name?.getAttribute("title")).toBe(LONG);
  });

  it("are found and ordered from the page, with a count that follows the filter", async () => {
    await mount();
    const names = () =>
      [...container.querySelectorAll(".signage-image__name")].map((node) => node.textContent);

    // Newest first by default.
    expect(names()[0]).toBe("Verse 2.png");
    expect(container.textContent).toContain("4 images");

    const search = container.querySelector("input[type='search']") as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    await act(async () => {
      setter?.call(search, "verse");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(names()).toEqual(["Verse 2.png", "Verse 10.png"]);
    expect(container.textContent).toContain("2 of 4 images");

    // Order is the shared select menu, not a browser dropdown.
    expect(container.querySelector("select")).toBeNull();
    await click(container.querySelector(".signage-library-sort button[role='combobox']"));
    await click(
      [...container.querySelectorAll(".signage-library-sort [role='option']")].find(
        (option) => option.textContent?.trim() === "Name A to Z",
      ),
    );
    expect(names()).toEqual(["Verse 2.png", "Verse 10.png"]);

    // Nothing matching says so and offers the way back.
    await act(async () => {
      setter?.call(search, "zzz");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(container.textContent).toContain("Nothing matches");
    await click(
      [...container.querySelectorAll("button")].find(
        (node) => node.textContent?.trim() === "Show all images",
      ),
    );
    expect(names()).toHaveLength(4);
  });
});

/** Files one of the backend's pictures in a folder before the page loads. */
function fileIn(
  backend: { images: { folderId: string | null }[] },
  index: number,
  folderId: string,
): void {
  const image = backend.images[index];
  if (image === undefined) {
    throw new Error(`No picture ${index} in the library.`);
  }
  image.folderId = folderId;
}

/** A small stateful backend for folders and the pictures filed in them. */
function folderBackend(options: { folders?: { id: string; name: string }[] } = {}) {
  const folders = options.folders ?? [];
  const images = LIBRARY.map((image) => ({ ...image }));
  const sent: { method: string; path: string; body?: unknown }[] = [];
  const counts = () =>
    folders.map((folder) => ({
      createdAt: "2026-10-01T10:00:00.000Z",
      id: folder.id,
      imageCount: images.filter((image) => image.folderId === folder.id).length,
      name: folder.name,
    }));
  const record = (method: string, path: string, init: RequestInit | undefined) => {
    // An upload's body is the picture, not JSON.
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
    sent.push({ method, path, ...(body === undefined ? {} : { body }) });
  };
  return {
    folders,
    images,
    routes: [
      { method: "GET", path: "settings", respond: () => jsonResponse(FAKE_SETTINGS) },
      { method: "GET", path: "images", respond: () => jsonResponse({ images }) },
      { method: "GET", path: "image-folders", respond: () => jsonResponse({ folders: counts() }) },
      {
        method: "POST",
        path: "image-folders",
        respond: ({ init, path }) => {
          record("POST", path, init);
          const created = {
            id: `folder-${folders.length + 1}`,
            name: JSON.parse(String(init?.body)).name,
          };
          folders.push(created);
          return jsonResponse({ folder: created }, 201);
        },
      },
      {
        method: "PATCH",
        path: /^image-folders\//u,
        respond: ({ init, path }) => {
          record("PATCH", path, init);
          const folder = folders.find((entry) => path.endsWith(entry.id));
          if (folder) {
            folder.name = JSON.parse(String(init?.body)).name;
          }
          return jsonResponse({ folder });
        },
      },
      {
        method: "DELETE",
        path: /^image-folders\//u,
        respond: ({ init, path }) => {
          record("DELETE", path, init);
          const index = folders.findIndex((entry) => path.endsWith(entry.id));
          const [removed] = index < 0 ? [] : folders.splice(index, 1);
          for (const image of images) {
            if (image.folderId === removed?.id) {
              image.folderId = null;
            }
          }
          return new Response(null, { status: 204 });
        },
      },
      {
        method: "PATCH",
        path: /^images\//u,
        respond: ({ init, path }) => {
          record("PATCH", path, init);
          const image = images.find((entry) => path.endsWith(entry.id));
          const body = JSON.parse(String(init?.body)) as { folderId?: string | null };
          if (image && body.folderId !== undefined) {
            image.folderId = body.folderId;
          }
          return jsonResponse({ image });
        },
      },
      {
        method: "POST",
        path: /^images\?/u,
        respond: ({ init, path }) => {
          record("POST", path, init);
          const name = new URLSearchParams(path.split("?")[1]).get("filename") ?? "new.png";
          const created = picture(`new-${images.length}`, name, "2026-10-05T10:00:00.000Z");
          images.push(created);
          return jsonResponse({ deduplicated: name === "dup.png", image: created }, 201);
        },
      },
    ] satisfies FakeHostRoute[],
    sent,
  };
}

async function mountWith(
  routes: readonly FakeHostRoute[],
  permissions = ["signage.view", "signage.assets.manage"],
) {
  const fake = createFakeHost({
    navigation: createFakeNavigation({ initialPath: "images" }),
    permissions,
    routes: [...routes],
  });
  await act(async () => {
    root.render(<SignageDashboard context={fake.context} />);
  });
  await settle();
  return fake;
}

function buttonWithText(
  label: string,
  within: ParentNode = container,
): HTMLButtonElement | undefined {
  return [...within.querySelectorAll("button")].find(
    (candidate) => candidate.textContent?.trim() === label,
  ) as HTMLButtonElement | undefined;
}

async function typeInto(input: HTMLInputElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function choose(within: Element | null, optionLabel: string): Promise<void> {
  await click(within?.querySelector("button[role='combobox']"));
  await click(
    [...(within?.querySelectorAll("[role='option']") ?? [])].find((option) =>
      option.textContent?.trim().startsWith(optionLabel),
    ),
  );
}

function folderChips(): string[] {
  return [...container.querySelectorAll(".signage-folder-chip")].map(
    (chip) => chip.textContent?.replace(/(\d+)$/, " ($1)").trim() ?? "",
  );
}

async function openFolder(name: string): Promise<void> {
  await click(
    [...container.querySelectorAll<HTMLButtonElement>(".signage-folder-chip")].find(
      (chip) => chip.querySelector(".signage-folder-chip__name")?.textContent === name,
    ),
  );
}

function viewTitle(): string | null | undefined {
  return container.querySelector(".signage-library-view__title")?.textContent;
}

async function key(input: Element | null, name: string): Promise<void> {
  await act(async () => {
    input?.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: name }));
  });
  await settle();
}

describe("renaming a picture in its card", () => {
  const cardFor = (name: string) =>
    [...container.querySelectorAll(".signage-image")].find((entry) =>
      entry.querySelector(".signage-image__name")?.textContent?.startsWith(name),
    ) as HTMLElement;

  it("changes only the name's own row: the frame, detail line and actions stay where they were", async () => {
    const backend = folderBackend();
    await mountWith(backend.routes);
    const card = cardFor("Welcome");
    const detail = card.querySelector(".signage-image__detail");
    const frame = card.querySelector(".signage-image__frame");
    const actions = card.querySelector(".signage-image__actions");
    const before = [...card.children].map((node) => node.className);

    await click(buttonWithText("Rename", card));

    const input = card.querySelector(".signage-image__title input") as HTMLInputElement;
    expect(input.value).toBe("Welcome.png");
    expect(card.querySelector(".signage-image__name")).toBeNull();
    // Same elements in the same places: nothing was added above or below, so no neighbour moves.
    expect(card.querySelector(".signage-image__detail")).toBe(detail);
    expect(card.querySelector(".signage-image__frame")).toBe(frame);
    expect(card.querySelector(".signage-image__actions")).toBe(actions);
    expect([...card.children].map((node) => node.className)).toEqual(before);
    expect(detail?.textContent).toBe("Enter to save, Escape to cancel");
  });

  it("saves on Enter and cancels on Escape", async () => {
    const backend = folderBackend();
    await mountWith(backend.routes);
    // While the name is a box the card can no longer be found by it, so it is held.
    const card = cardFor("Welcome");

    await click(buttonWithText("Rename", card));
    await typeInto(card.querySelector("input") as HTMLInputElement, "Welcome back.png");
    await key(card.querySelector("input"), "Escape");
    expect(card.querySelector("input")).toBeNull();
    expect(card.querySelector(".signage-image__name")?.textContent).toBe("Welcome.png");
    expect(backend.sent.some((entry) => entry.method === "PATCH")).toBe(false);

    await click(buttonWithText("Rename", card));
    await typeInto(card.querySelector("input") as HTMLInputElement, "Welcome back.png");
    await key(card.querySelector("input"), "Enter");
    expect(backend.sent.at(-1)).toEqual({
      body: { displayName: "Welcome back.png" },
      method: "PATCH",
      path: "images/a",
    });
  });

  it("says a blank name is not allowed in the card's own detail line, and sends nothing", async () => {
    const backend = folderBackend();
    await mountWith(backend.routes);
    const card = cardFor("Welcome");
    const detail = card.querySelector(".signage-image__detail");

    await click(buttonWithText("Rename", card));
    await typeInto(card.querySelector("input") as HTMLInputElement, "   ");
    await key(card.querySelector("input"), "Enter");

    expect(card.querySelector(".signage-image__detail")).toBe(detail);
    expect(detail?.textContent).toBe("A picture needs a name.");
    expect(detail?.getAttribute("role")).toBe("alert");
    expect(card.querySelector("input")?.getAttribute("aria-invalid")).toBe("true");
    expect(backend.sent.some((entry) => entry.method === "PATCH")).toBe(false);
  });

  it("offers a long name whole to edit, while the card keeps showing one line of it", async () => {
    await mountWith(folderBackend().routes);
    const card = cardFor("Volunteers");

    await click(buttonWithText("Rename", card));
    expect((card.querySelector("input") as HTMLInputElement).value).toBe(LONG);
    expect(card.querySelectorAll(".signage-image__title > *")).toHaveLength(1);
  });
});

describe("folders", () => {
  it("show no empty bar before there is one, but a plain way to make the first beside Add images", async () => {
    await mountWith(folderBackend().routes);

    expect(container.querySelector(".signage-folder-bar")).toBeNull();
    expect(container.querySelector(".signage-image__folder")).toBeNull();
    expect(container.textContent).toContain("Keep a long library tidy");
    const create = buttonWithText("+ New folder");
    expect(create?.className).toContain("ek-button--secondary");
    // It sits in the same row as the primary control, not in a strip of its own further down.
    expect(create?.parentElement).toBe(
      container.querySelector(".signage-upload-trigger")?.parentElement,
    );
    expect(viewTitle()).toBe("All images");
  });

  it("are made from a one-question dialog, then shown, so the next step is filing pictures in it", async () => {
    const backend = folderBackend();
    await mountWith(backend.routes);

    await click(buttonWithText("+ New folder"));
    const dialog = container.querySelector("[data-testid='signage-folder-dialog']") as Element;
    await typeInto(dialog.querySelector("input") as HTMLInputElement, "Easter");
    await click(buttonWithText("Create folder", dialog));

    expect(backend.sent[0]).toEqual({
      body: { name: "Easter" },
      method: "POST",
      path: "image-folders",
    });
    // It is the folder being looked at, and it is empty, and says so.
    expect(container.textContent).toContain("This folder is empty");
    expect(viewTitle()).toBe("Easter");
    expect(container.querySelector(".signage-folder-bar")).not.toBeNull();
    expect(
      container.querySelector(".signage-folder-chip[aria-pressed='true']")?.textContent,
    ).toContain("Easter");
  });

  it("file a picture with one choice on its card, and out again with another", async () => {
    const backend = folderBackend({ folders: [{ id: "folder-1", name: "Easter" }] });
    await mountWith(backend.routes);

    const card = [...container.querySelectorAll(".signage-image")].find((entry) =>
      entry.textContent?.includes("Welcome.png"),
    ) as Element;
    await choose(card.querySelector(".signage-image__folder"), "Easter");
    expect(backend.sent).toContainEqual({
      body: { folderId: "folder-1" },
      method: "PATCH",
      path: "images/a",
    });

    await choose(card.querySelector(".signage-image__folder"), "Not in a folder");
    expect(backend.sent.at(-1)).toEqual({
      body: { folderId: null },
      method: "PATCH",
      path: "images/a",
    });
  });

  it("narrow the library to one folder, or to what is in none, with counts that add up", async () => {
    const backend = folderBackend({ folders: [{ id: "folder-1", name: "Easter" }] });
    fileIn(backend, 0, "folder-1");
    fileIn(backend, 2, "folder-1");
    await mountWith(backend.routes);
    const names = () =>
      [...container.querySelectorAll(".signage-image__name")].map((node) => node.textContent);

    expect(names()).toHaveLength(4);
    expect(folderChips()).toEqual(["All images (4)", "Not in a folder (2)", "Easter (2)"]);
    expect(viewTitle()).toBe("All images");
    expect(container.querySelector(".signage-library-view__actions")).toBeNull();

    await openFolder("Easter");
    expect(names().sort()).toEqual(["Verse 10.png", "Welcome.png"]);
    expect(viewTitle()).toBe("Easter");
    expect(container.querySelector(".signage-library-count")?.textContent).toBe(
      "2 of 4 images shown",
    );
    await openFolder("Not in a folder");
    expect(names().sort()).toEqual([LONG, "Verse 2.png"].sort());
    expect(viewTitle()).toBe("Not in a folder");
    // Exactly one chip says which view this is, to assistive technology as well as by colour.
    expect(container.querySelectorAll(".signage-folder-chip[aria-pressed='true']")).toHaveLength(1);
    await openFolder("All images");
    expect(names()).toHaveLength(4);
  });

  it("are renamed, and deleted only after saying the pictures stay", async () => {
    const backend = folderBackend({ folders: [{ id: "folder-1", name: "Easter" }] });
    fileIn(backend, 0, "folder-1");
    await mountWith(backend.routes);
    await openFolder("Easter");

    await click(buttonWithText("Rename folder"));
    const rename = container.querySelector("[data-testid='signage-folder-dialog']") as Element;
    expect((rename.querySelector("input") as HTMLInputElement).value).toBe("Easter");
    await typeInto(rename.querySelector("input") as HTMLInputElement, "Easter 2026");
    await click(buttonWithText("Save", rename));
    expect(backend.sent.at(-1)).toEqual({
      body: { name: "Easter 2026" },
      method: "PATCH",
      path: "image-folders/folder-1",
    });

    await click(buttonWithText("Delete folder"));
    const confirm = container.querySelector(
      "[data-testid='signage-folder-delete-dialog']",
    ) as Element;
    expect(confirm.textContent).toContain("stays in your library");
    expect(confirm.textContent).toContain("Not in a folder");
    expect(backend.sent.some((entry) => entry.method === "DELETE")).toBe(false);
    await click(buttonWithText("Delete folder", confirm));

    expect(backend.sent.at(-1)).toMatchObject({ method: "DELETE", path: "image-folders/folder-1" });
    // The picture is still here, now filed under nothing, and the library shows everything again.
    expect(backend.images).toHaveLength(4);
    expect(backend.images[0]?.folderId).toBeNull();
    expect(container.querySelectorAll(".signage-image")).toHaveLength(4);
  });

  it("take a new upload into the folder being looked at, but leave a duplicate where it was", async () => {
    const backend = folderBackend({ folders: [{ id: "folder-1", name: "Easter" }] });
    await mountWith(backend.routes);
    await openFolder("Easter");

    const input = container.querySelector(
      "[data-testid='signage-upload-input']",
    ) as HTMLInputElement;
    Object.defineProperty(input, "files", {
      configurable: true,
      value: [
        { name: "fresh.png", size: 1024, type: "image/png" },
        { name: "dup.png", size: 1024, type: "image/png" },
      ],
    });
    await act(async () => {
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
    for (let index = 0; index < 4; index += 1) {
      await settle();
    }

    const filed = backend.sent.filter(
      (entry) => entry.method === "PATCH" && entry.path.startsWith("images/"),
    );
    expect(filed).toHaveLength(1);
    expect(filed[0]?.body).toEqual({ folderId: "folder-1" });
    expect(filed[0]?.path).toBe("images/new-4");
  });

  it("are read-only for someone who may only look", async () => {
    const backend = folderBackend({ folders: [{ id: "folder-1", name: "Easter" }] });
    fileIn(backend, 0, "folder-1");
    await mountWith(backend.routes, ["signage.view"]);

    expect(buttonWithText("+ New folder")).toBeUndefined();
    expect(container.querySelector(".signage-image__folder")).toBeNull();
    // They can still see which folder a picture is in, and look inside one.
    expect(container.textContent).toContain("In Easter");
    expect(container.querySelector(".signage-folder-bar")).not.toBeNull();
    await openFolder("Easter");
    expect(container.querySelector(".signage-library-view__actions")).toBeNull();
  });
});
