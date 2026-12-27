import { readFile } from "node:fs/promises";
import {
  EMPTY_MODULE_CONFIGURATION,
  MODULE_NAVIGATION_ICONS,
  moduleManifestNavigation,
  parseModuleManifest,
} from "@ekklesia/module-sdk";
import { describe, expect, it } from "vitest";
import moduleRuntime from "../src/server/index.js";
import { readSignageSettings } from "../src/server/settings.js";
import { SIGNAGE_DEFAULT_SETTINGS } from "../src/shared/settings.js";
import { SIGNAGE_VERSION } from "../src/shared/version.js";
import { SIGNAGE_DECLARED_PAGES, SIGNAGE_LANDING_PAGE } from "../src/ui/navigation.js";
import {
  fakeConfiguration,
  fakeHandlerContext,
  findRoute,
  registerModule,
} from "./support/module-harness.js";

/** Signage's own copy of Core's overlap rule: two routes of one module under one method must never
 * be able to match the same request path, because they may carry different permissions. */
function overlappingRoutes(routes: readonly { method: string; path: string }[]): readonly string[] {
  const segmentsOf = (path: string) => (path === "/" ? [] : path.slice(1).split("/"));
  const collisions: string[] = [];
  for (let left = 0; left < routes.length; left += 1) {
    for (let right = left + 1; right < routes.length; right += 1) {
      const first = routes[left];
      const second = routes[right];
      if (!first || !second || first.method !== second.method) {
        continue;
      }
      const a = segmentsOf(first.path);
      const b = segmentsOf(second.path);
      if (a.length !== b.length) {
        continue;
      }
      const overlaps = a.every((segment, index) => {
        const other = b[index] as string;
        return segment.startsWith(":") || other.startsWith(":") || segment === other;
      });
      if (overlaps) {
        collisions.push(`${first.method} ${first.path} ~ ${second.path}`);
      }
    }
  }
  return collisions;
}

const packageVersion = (
  JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")) as {
    version: string;
  }
).version;

async function readManifest() {
  const manifestUrl = new URL("../ekklesia.module.json", import.meta.url);
  return parseModuleManifest(JSON.parse(await readFile(manifestUrl, "utf8")) as unknown);
}

describe("Signage module manifest", () => {
  it("declares the extension seams other modules reach Signage through", async () => {
    const manifest = await readManifest();

    // The backend seam and the browser seam are versioned separately on purpose: a provider's
    // registration contract and its renderer's input contract have different lifecycles, and
    // versioning them together would force every provider to rebuild whenever either moved.
    expect(manifest.capabilities).toEqual([
      { id: "signage.content-providers", version: "1.1.0" },
      { id: "signage.slide-renderer", version: "1.1.0" },
      { id: "signage.playback", version: "1.0.0" },
      { id: "signage.displays", version: "1.0.0" },
    ]);
  });

  it("declares the module's product identity at the current manifest version", async () => {
    const manifest = await readManifest();

    // Version 10 classifies every permission and bucket (platform ADR 0078). The platform range starts
    // at 0.2.13, the first Ekklesia whose installer can verify a release, so the oldest one that can
    // install Signage's (platform #390, ci/platform.env). It ends before 0.3.0, the next minor line, which Signage has not been
    // tested on yet (Stage 2 plan decision D3; platform #153). The Module SDK range is the oldest SDK
    // whose API Signage's code uses (it built against 0.2.6); at runtime the SDK is the platform's own
    // version.
    expect(manifest.manifestVersion).toBe(10);
    expect(manifest.id).toBe("signage");
    expect(manifest.name).toBe("Signage");
    // One version everywhere, whatever it is: `main` carries the last release's, and the release
    // workflow sets the next one in the release commit (docs/releasing.md). Never a literal here.
    expect(manifest.version).toBe(packageVersion);
    expect(SIGNAGE_VERSION).toBe(packageVersion);
    expect(manifest.compatibility).toEqual({
      moduleSdk: ">=0.2.6 <0.3.0",
      platform: ">=0.2.13 <0.3.0",
    });
  });

  it("declares the Module Database ABI v1, so the platform hands it an executor and no ORM object", async () => {
    const manifest = await readManifest();

    // Platform ADR 0050: with `database.abi: 1`, `services.database` is the ABI v1 executor. Without
    // it, a version 8 manifest would get the legacy Drizzle facade Signage no longer compiles against.
    expect(manifest.database).toEqual({ abi: 1 });
  });

  it("declares every Signage permission, and none of them publicly", async () => {
    const manifest = await readManifest();

    expect(manifest.permissions.map((permission) => permission.id)).toEqual([
      "signage.view",
      "signage.assets.manage",
      "signage.timelines.manage",
      "signage.playback.control",
      "signage.displays.manage",
      "signage.display.view",
    ]);
    // Nothing Signage owns is readable by an unauthenticated caller: a timeline names a church's
    // schedule, and a display is a screen someone paired.
    expect(manifest.permissions.every((permission) => permission.baseline === "restricted")).toBe(
      true,
    );
    for (const permission of manifest.permissions) {
      expect(permission.description.length).toBeGreaterThan(0);
    }
  });

  it("declares one logical storage bucket and names no storage service anywhere", async () => {
    const manifest = await readManifest();
    const raw = await readFile(new URL("../ekklesia.module.json", import.meta.url), "utf8");

    expect(manifest.storage.buckets).toEqual([
      {
        id: "native-images",
        description:
          "Archived original uploads and generated renditions for Signage's native images.",
        // Church announcement images, shown on lobby screens: ordinary church data (ADR 0078 §7a).
        protection: "internal",
      },
    ]);
    // A module that configured its own object store would be welded to one deployment (ADR 0030).
    for (const forbidden of ["s3", "seaweed", "minio", "endpoint", "accessKey", "region"]) {
      expect(raw.toLowerCase()).not.toContain(forbidden.toLowerCase());
    }
  });

  it("declares both browser artifacts, with the display gated on a non-public permission", async () => {
    const manifest = await readManifest();

    expect(manifest.entrypoints.server).toBe("./dist/server/index.js");
    expect(manifest.entrypoints.ui).toBe("./dist/ui/index.js");
    expect(manifest.entrypoints.display).toEqual({
      artifact: "./dist/display/index.js",
      permission: "signage.display.view",
    });
  });

  it("declares only operator settings, every one of them with a safe default and no secret", async () => {
    const manifest = await readManifest();

    expect(manifest.configuration.map((entry) => entry.key)).toEqual([
      "timezone",
      "nativeImageDurationSeconds",
      "crossfadeMilliseconds",
      "defaultBackgroundMode",
      "defaultBackgroundColor",
      "defaultBackgroundDarkened",
      "defaultBlurPixels",
      "providerTimeoutMilliseconds",
      "playbackHistoryLimit",
      "viewerHeartbeatWriteSeconds",
    ]);
    // Nothing Signage needs configured has no safe default, so nothing can block it from starting.
    expect(manifest.configuration.every((entry) => entry.required === false)).toBe(true);
    expect(manifest.configuration.some((entry) => entry.type === "secret")).toBe(false);
  });
});

/** What a release's document declares today: the seams gained pictures and a display name, which are
 * optional, so both moved to 1.1.0 and nothing written against 1.0.0 stops matching (ADR 0018). */
function withPictureSeams(value: Record<string, unknown>): Record<string, unknown> {
  const capabilities = value.capabilities as { id: string; version: string }[];
  return {
    ...value,
    capabilities: capabilities.map((capability) =>
      ["signage.content-providers", "signage.slide-renderer"].includes(capability.id)
        ? { ...capability, version: "1.1.0" }
        : capability,
    ),
  };
}

describe("Signage's manifest version 10 classification (platform ADRs 0076, 0078)", () => {
  async function classified() {
    const manifest = await readManifest();
    if (manifest.manifestVersion !== 10) throw new Error("Signage declares manifest version 10.");
    return manifest;
  }

  it("classifies all six permissions internal, so none is protected and none is unclassified", async () => {
    const manifest = await classified();
    expect(manifest.permissions.map(({ id, protection }) => [id, protection])).toEqual([
      ["signage.view", "internal"],
      ["signage.assets.manage", "internal"],
      ["signage.timelines.manage", "internal"],
      ["signage.playback.control", "internal"],
      ["signage.displays.manage", "internal"],
      ["signage.display.view", "internal"],
    ]);
    // A protected level would be refused by Core while the owner role exists, and in production until
    // encryption is activated. Signage holds schedules and announcement images, not protected records.
    expect(
      manifest.permissions.some(
        (p) => p.protection === "sensitive" || p.protection === "safeguarding",
      ),
    ).toBe(false);
  });

  it("grants nothing new through metadata: no scopes, implications, relationship grants, or templates", async () => {
    const manifest = await classified();
    for (const permission of manifest.permissions) {
      // Every permission is still unscoped, implies nothing, and is not relationship-grantable, so each
      // grant made under manifest 9 means exactly what it meant, and nobody gains anything.
      expect(permission.scopes, permission.id).toEqual([]);
      expect(permission.implies, permission.id).toEqual([]);
      expect(permission.relationshipGrantable, permission.id).toBe(false);
      expect(permission.baseline, permission.id).toBe("restricted");
    }
    expect(manifest.scopeTypes).toEqual([]);
    expect(manifest.roleTemplates).toEqual([]);
  });

  it("requests no account or audit service Core has not built", async () => {
    const manifest = await classified();
    expect(manifest.account).toEqual({
      displayNames: false,
      events: [],
      postRegistrationSteps: [],
    });
    expect(manifest.audit).toEqual({ actions: [] });
  });

  it("keeps the display gated on the same internal permission, so paired screens keep working", async () => {
    const manifest = await classified();
    expect(manifest.entrypoints.display?.permission).toBe("signage.display.view");
    expect(manifest.permissions.find((p) => p.id === "signage.display.view")?.protection).toBe(
      "internal",
    );
  });

  it("changes nothing the released 0.2.0 manifest declared except its version, range, sentence, classification, entry labels, and the Providers page", async () => {
    const released = JSON.parse(
      await readFile(new URL("./fixtures/signage-0.2.0.module.json", import.meta.url), "utf8"),
    ) as Record<string, unknown>;
    const current = JSON.parse(
      await readFile(new URL("../ekklesia.module.json", import.meta.url), "utf8"),
    ) as Record<string, unknown>;
    expect(released.manifestVersion).toBe(9);
    const unclassify = (value: Record<string, unknown>) => {
      // Signage's own version is whatever release this is: never part of what the release declares.
      // Its sentence is only what the Dashboard's list of modules shows.
      const {
        manifestVersion: _manifest,
        version: _release,
        compatibility: _range,
        description: _sentence,
        ...rest
      } = value;
      const permissions = (rest.permissions as Record<string, unknown>[]).map(
        ({ protection: _level, ...permission }) => permission,
      );
      const storage = rest.storage as { buckets: Record<string, unknown>[] };
      const buckets = storage.buckets.map(({ protection: _level, ...bucket }) => bucket);
      // The landing label and the entry icons are presentation only (ADR 0011, platform ADR 0069),
      // pinned by the navigation tests below; the pages themselves must stay the release's.
      const {
        landingLabel: _label,
        landingIcon: _landing,
        ...navigation
      } = rest.navigation as { pages: Record<string, unknown>[] } & Record<string, unknown>;
      const pages = navigation.pages.map(({ icon: _icon, ...page }) => page);
      return {
        ...rest,
        navigation: { ...navigation, pages },
        permissions,
        storage: { ...storage, buckets },
      };
    };
    // Providers left the sidebar (ADR 0013): its page is the one entry removed, and nothing else.
    const withoutProviders = (value: Record<string, unknown>) => {
      const navigation = value.navigation as { pages: { id: string }[] } & Record<string, unknown>;
      const pages = navigation.pages.filter((page) => page.id !== "providers");
      return { ...value, navigation: { ...navigation, pages } };
    };
    const currentPages = (current.navigation as { pages: { id: string }[] }).pages;
    expect(currentPages.map((page) => page.id)).not.toContain("providers");
    // Ids, baselines, descriptions, configuration, the other pages, entrypoints, and the database ABI
    // are the release's, so every grant, setting, and paired display carries over.
    expect(unclassify(current)).toEqual(withPictureSeams(withoutProviders(unclassify(released))));
  });
});

describe("Signage Dashboard navigation (manifest v9)", () => {
  it("draws Signage with a curated Lucide icon the platform can draw", async () => {
    const { icon } = moduleManifestNavigation(await readManifest());

    expect(icon).toBe("monitor-play");
    expect(MODULE_NAVIGATION_ICONS).toContain(icon);
  });

  it("names its landing view Playback, with an icon, and keeps the module's own name out of it", async () => {
    const { landingIcon, landingLabel } = moduleManifestNavigation(await readManifest());

    // Platform ADR 0069: the entry that opens `/signage` says what a person does there, not which
    // module it is, because the header above it already names the module.
    expect(landingLabel).toBe("Playback");
    expect(landingIcon).toBe("play");
    expect(MODULE_NAVIGATION_ICONS).toContain(landingIcon);
  });

  it("declares exactly the pages Signage has beyond its landing view, in sidebar order", async () => {
    const { pages } = moduleManifestNavigation(await readManifest());

    expect(pages).toEqual([
      { icon: "clock", id: "timelines", label: "Timelines", path: "timelines" },
      { icon: "image", id: "images", label: "Images", path: "images" },
      { icon: "tv", id: "displays", label: "Displays", path: "displays" },
    ]);
  });

  it("keeps Providers out of the sidebar while the provider capability stays declared", async () => {
    const manifest = await readManifest();
    const { pages } = moduleManifestNavigation(manifest);

    // One built-in provider is an implementation detail, not something a volunteer navigates to. The
    // contract other modules reach Signage through is untouched.
    expect(pages.map((page) => page.id)).not.toContain("providers");
    expect(manifest.capabilities.map((capability) => capability.id)).toContain(
      "signage.content-providers",
    );
  });

  it("gives every entry an icon from the platform's curated registry, or none at all", async () => {
    const { landingIcon, pages } = moduleManifestNavigation(await readManifest());

    // Platform ADR 0069: icon all of a module's entries or none, so the labels line up.
    const icons = [landingIcon, ...pages.map((page) => page.icon)];
    expect(icons.every((icon) => icon !== undefined)).toBe(true);
    for (const icon of icons) {
      expect(MODULE_NAVIGATION_ICONS).toContain(icon);
    }
    expect(new Set(icons).size).toBe(icons.length);
  });

  it("holds the manifest's pages and the screens the UI can show equal", async () => {
    const { pages } = moduleManifestNavigation(await readManifest());

    // A page declared with no screen would be a sidebar link to the landing view; a screen with no
    // declaration would be unreachable. Either is a mistake the platform cannot see.
    expect(pages.map(({ id, path }) => ({ id, path }))).toEqual(
      SIGNAGE_DECLARED_PAGES.map(({ id, path }) => ({ id, path })),
    );
  });

  it("keeps the landing view out of the declared pages, so it has one address", async () => {
    const { pages } = moduleManifestNavigation(await readManifest());

    // `/signage` is the landing view (Playback). The platform refuses a page at the root's path, and
    // a page named for the landing view would give Playback two addresses (ADR 0063).
    expect(pages.map((page) => page.id)).not.toContain(SIGNAGE_LANDING_PAGE);
    expect(pages.every((page) => page.path !== "")).toBe(true);
    expect(pages.map((page) => page.path)).not.toContain(SIGNAGE_LANDING_PAGE);
  });

  it("has no duplicate identifier or path, and no page beneath another", async () => {
    const { pages } = moduleManifestNavigation(await readManifest());

    expect(new Set(pages.map((page) => page.id)).size).toBe(pages.length);
    expect(new Set(pages.map((page) => page.path)).size).toBe(pages.length);
    for (const page of pages) {
      expect(pages.some((other) => other !== page && page.path.startsWith(`${other.path}/`))).toBe(
        false,
      );
    }
  });

  it("declares navigation only: no groups, categories, placements, or order of its own", async () => {
    const raw = JSON.parse(
      await readFile(new URL("../ekklesia.module.json", import.meta.url), "utf8"),
    ) as { navigation: Record<string, unknown> };

    // Grouping is the administrator's, and the platform's schema is strict, so anything else would be
    // refused at install. The test names the intent so a future edit cannot add it quietly.
    expect(Object.keys(raw.navigation).sort()).toEqual([
      "icon",
      "landingIcon",
      "landingLabel",
      "pages",
    ]);
    for (const page of raw.navigation.pages as Record<string, unknown>[]) {
      expect(Object.keys(page).sort()).toEqual(["icon", "id", "label", "path"]);
    }
  });

  it("is refused by the platform's own parser if an entry names an icon it cannot draw", async () => {
    const raw = JSON.parse(
      await readFile(new URL("../ekklesia.module.json", import.meta.url), "utf8"),
    ) as { navigation: { pages: Record<string, unknown>[] } };

    expect(() =>
      parseModuleManifest({
        ...raw,
        navigation: { ...raw.navigation, landingIcon: "signage" },
      }),
    ).toThrow();
    expect(() =>
      parseModuleManifest({
        ...raw,
        navigation: {
          ...raw.navigation,
          pages: [{ ...(raw.navigation.pages[0] ?? {}), icon: "<svg />" }],
        },
      }),
    ).toThrow();
  });

  it("is refused by the platform's own parser if a page lies about its path", async () => {
    const raw = JSON.parse(
      await readFile(new URL("../ekklesia.module.json", import.meta.url), "utf8"),
    ) as { navigation: { pages: { id: string; label: string; path: string }[] } };
    const withPage = (page: { id: string; label: string; path: string }) =>
      parseModuleManifest({
        ...raw,
        navigation: { ...raw.navigation, pages: [...raw.navigation.pages, page] },
      });

    // The same rules Core enforces at discovery, so the declaration cannot drift into one it refuses.
    expect(() => withPage({ id: "bad", label: "Bad", path: "/timelines" })).toThrow();
    expect(() => withPage({ id: "bad", label: "Bad", path: "timelines/archive" })).toThrow();
    expect(() => withPage({ id: "timelines", label: "Again", path: "again" })).toThrow();
    expect(() => withPage({ id: "bad", label: "Bad", path: "../api" })).toThrow();
  });
});

describe("Released Signage 0.1.5 (manifest v8)", () => {
  it("is still a valid manifest, with no icon and no pages", async () => {
    // The manifest installations run today. The platform accepts version 8 beside version 9 (ADR
    // 0063), and a v8 module has just its landing view and its Settings.
    const released = parseModuleManifest(
      JSON.parse(
        await readFile(new URL("./fixtures/signage-0.1.5.module.json", import.meta.url), "utf8"),
      ) as unknown,
    );

    expect(released.manifestVersion).toBe(8);
    expect(released.version).toBe("0.1.5");
    expect(moduleManifestNavigation(released)).toEqual({ icon: undefined, pages: [] });
  });

  it("changes nothing a v8 document declared except its versions, range, sentence, and navigation", async () => {
    const released = JSON.parse(
      await readFile(new URL("./fixtures/signage-0.1.5.module.json", import.meta.url), "utf8"),
    ) as Record<string, unknown>;
    const current = JSON.parse(
      await readFile(new URL("../ekklesia.module.json", import.meta.url), "utf8"),
    ) as Record<string, unknown>;
    // The module's own release version (0.1.5 -> 0.2.0) is not part of what a manifest schema changed.
    // Nor is the sentence that the Dashboard's list of modules shows.
    const {
      manifestVersion: _v8,
      version: _s8,
      compatibility: _c8,
      description: _d8,
      ...before
    } = released;
    const {
      manifestVersion: _v10,
      version: _s10,
      compatibility: _c10,
      description: _d10,
      navigation: _navigation,
      ...rest
    } = current;
    // Manifest 10's classification is new metadata, not a change to what was declared.
    const after = {
      ...rest,
      permissions: (rest.permissions as Record<string, unknown>[]).map(
        ({ protection: _level, ...permission }) => permission,
      ),
      storage: {
        buckets: (rest.storage as { buckets: Record<string, unknown>[] }).buckets.map(
          ({ protection: _level, ...bucket }) => bucket,
        ),
      },
    };

    // Permissions, configuration, storage, entrypoints, and the database ABI are the same as the
    // release's, so an administrator's grants and settings carry over untouched.
    expect(after).toEqual(withPictureSeams(before));
  });
});

describe("Signage server runtime", () => {
  it("exports the typed runtime definition the compiled server entrypoint publishes", async () => {
    // The runtime's database declaration must match the manifest's, or Core refuses to start it.
    expect(moduleRuntime).toMatchObject({
      database: { abi: 1 },
      id: "signage",
      version: SIGNAGE_VERSION,
    });
  });

  it("registers its routes declaratively, with no database, storage, or realtime work", async () => {
    const registration = await registerModule();

    expect(registration.routes.map((route) => `${route.method} ${route.path}`).sort()).toEqual([
      "DELETE /channel-groups/:groupId",
      "DELETE /channels/:channelId",
      "DELETE /image-folders/:folderId",
      "DELETE /images/:imageId",
      "DELETE /timelines/:timelineId",
      "DELETE /timelines/:timelineId/slots/:slotId",
      "DELETE /timelines/:timelineId/sources/:sourceId",
      "DELETE /viewers/:viewerId",
      "GET /channel-groups",
      "GET /channels/:channelId/display-state",
      "GET /image-folders",
      "GET /images",
      "GET /images/:imageId",
      "GET /playback/:groupId",
      "GET /providers",
      "GET /providers/:providerId/items",
      "GET /providers/:providerId/sources",
      "GET /settings",
      "GET /timelines",
      "GET /timelines/:timelineId",
      "GET /viewers",
      "GET /viewers/:viewerId/display-state",
      "PATCH /image-folders/:folderId",
      "PATCH /images/:imageId",
      "PATCH /timelines/:timelineId",
      "PATCH /timelines/:timelineId/slots/:slotId",
      "PATCH /viewers/:viewerId",
      "POST /channel-groups",
      "POST /channel-groups/:groupId/channels",
      "POST /image-folders",
      "POST /images",
      "POST /playback/:groupId/activate",
      "POST /playback/:groupId/blackout",
      "POST /playback/:groupId/next",
      "POST /playback/:groupId/pause",
      "POST /playback/:groupId/previous",
      "POST /playback/:groupId/reload",
      "POST /playback/:groupId/resume",
      "POST /playback/:groupId/static",
      "POST /timelines",
      "POST /timelines/:timelineId/duplicate",
      "POST /timelines/:timelineId/slots",
      "POST /timelines/:timelineId/sources",
      "POST /viewers/:viewerId/heartbeat",
      "POST /viewers/session",
      "PUT /timelines/:timelineId/slot-order",
    ]);
    // Every route makes the body decision consciously, names a permission Signage's own manifest
    // declares, and cannot collide with another — Core refuses a module whose routes overlap, and
    // discovering that at API startup is discovering it in production.
    for (const route of registration.routes) {
      expect(route.permission.startsWith("signage.")).toBe(true);
      expect(Number.isSafeInteger(route.maxBodyBytes)).toBe(true);
    }
    expect(overlappingRoutes(registration.routes)).toEqual([]);
    // Every declared capability is registered during `register`, because Core refuses a module that
    // declares one and does not.
    expect([...registration.provided.keys()].sort()).toEqual([
      "signage.content-providers",
      "signage.displays",
      "signage.playback",
      "signage.slide-renderer",
    ]);
    // Two realtime channels, each gated on a permission Signage owns: what a display needs, and
    // what the dashboard needs, are different audiences and different permissions.
    expect(registration.channels).toEqual([
      { channel: "display-state", permission: "signage.display.view" },
      { channel: "management-state", permission: "signage.view" },
    ]);
    const upload = findRoute(registration, "POST", "/images");
    expect(upload).toMatchObject({
      bodyMode: "streamed",
      maxBodyBytes: 26_214_400,
      permission: "signage.assets.manage",
    });
    // Exactly one route streams. Everything else takes a small buffered body, or none at all.
    expect(registration.routes.filter((route) => route.bodyMode === "streamed")).toHaveLength(1);
    expect(findRoute(registration, "GET", "/settings").maxBodyBytes).toBe(0);
  });

  it("serves its own effective settings, and never a configuration value it did not choose to expose", async () => {
    const route = findRoute(await registerModule(), "GET", "/settings");

    const response = await route.handler(
      new Request("http://localhost/settings"),
      fakeHandlerContext({
        config: fakeConfiguration({
          crossfadeMilliseconds: 400,
          nativeImageDurationSeconds: 12,
          timezone: "America/Denver",
        }),
      }),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      crossfadeMs: 400,
      moduleVersion: SIGNAGE_VERSION,
      nativeImageDurationMs: 12_000,
      nativePresentation: SIGNAGE_DEFAULT_SETTINGS.nativePresentation,
      rendererInputVersion: "1.1.0",
      timezone: "America/Denver",
      // The dashboard is told the limits the server enforces rather than hardcoding them: a UI that
      // believed a stale limit would offer an upload the server refuses.
      uploads: { batchMaxFiles: 20, concurrency: 3, maxBytes: 26_214_400, maxPixels: 40_000_000 },
    });
  });
});

describe("Signage settings", () => {
  it("falls back to exactly the defaults the manifest declares", async () => {
    const manifest = await readManifest();
    const settings = readSignageSettings(EMPTY_MODULE_CONFIGURATION);
    const declared = new Map(manifest.configuration.map((entry) => [entry.key, entry]));

    expect(settings).toEqual(SIGNAGE_DEFAULT_SETTINGS);
    // The one place these two could drift is exactly the place a stale default would be invisible.
    expect(declared.get("timezone")).toMatchObject({ default: settings.timezone });
    expect(declared.get("nativeImageDurationSeconds")).toMatchObject({
      default: settings.nativeImageDurationMs / 1000,
    });
    expect(declared.get("crossfadeMilliseconds")).toMatchObject({ default: settings.crossfadeMs });
    expect(declared.get("defaultBlurPixels")).toMatchObject({
      default: settings.nativePresentation.blurPixels,
    });
    expect(declared.get("playbackHistoryLimit")).toMatchObject({
      default: settings.playbackHistoryLimit,
    });
  });

  it("refuses a background colour that is not a plain six-digit hex value", () => {
    const settings = readSignageSettings(
      fakeConfiguration({ defaultBackgroundColor: "red; background: url(x)" }),
    );

    expect(settings.nativePresentation.backgroundColor).toBe("#000000");
  });

  it("refuses a background mode Signage does not implement", () => {
    const settings = readSignageSettings(fakeConfiguration({ defaultBackgroundMode: "rainbow" }));

    expect(settings.nativePresentation.backgroundMode).toBe("blurred");
  });
});
