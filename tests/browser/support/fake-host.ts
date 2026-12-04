import { readFileSync } from "node:fs";
import { join } from "node:path";
import { moduleManifestNavigation, parseModuleManifest } from "@ekklesia/module-sdk";
import {
  type ModuleContributionDescriptor,
  type ModuleUiApiClient,
  type ModuleUiContributions,
  type ModuleUiHostContext,
  type ModuleUiLink,
  type ModuleUiLocation,
  type ModuleUiNavigation,
  ModuleUiNavigationError,
  type MountedModuleContribution,
  type MountModuleContributionOptions,
} from "@ekklesia/module-ui-sdk";
import { SIGNAGE_VERSION } from "../../../src/shared/version.js";

/**
 * A host, as a module's artifact actually experiences one.
 *
 * Requests are matched on the **relative** path a module asks for, which is what proves the artifact
 * never builds `/api/v1/modules/signage/...`: a route table keyed on Ekklesia's private prefix would
 * simply never match.
 */
export interface FakeHostRoute {
  readonly method: string;
  readonly path: string | RegExp;
  readonly respond: (request: {
    readonly path: string;
    readonly init: RequestInit | undefined;
  }) => Response | Promise<Response>;
}

/**
 * The Dashboard's module navigation, as Signage's UI experiences it: the capability of ADR 0063 over
 * the pages Signage's **real manifest** declares, so a test cannot pass against a page the manifest
 * does not list.
 *
 * It keeps a history so Back and Forward can be driven, and it refuses what Core refuses: a path
 * that is neither the root nor at or beneath a declared page throws `ModuleUiNavigationError`.
 */
export interface FakeNavigation extends ModuleUiNavigation {
  /** Every address visited, oldest first, as module-relative paths. */
  readonly entries: readonly string[];
  /** Index into `entries` of where the module is now. */
  readonly index: number;
  back(): void;
  forward(): void;
  /** A sidebar click or a pasted address: moves without going through the module's own capability. */
  visit(path: string): void;
}

export function declaredNavigationPages(): readonly { id: string; label: string; path: string }[] {
  const manifest = parseModuleManifest(
    JSON.parse(readFileSync(join(import.meta.dirname, "../../../ekklesia.module.json"), "utf8")),
  );
  return moduleManifestNavigation(manifest).pages;
}

export function createFakeNavigation(
  options: { readonly initialPath?: string; readonly settings?: boolean } = {},
): FakeNavigation {
  const pages = declaredNavigationPages();
  const entries: string[] = [];
  const listeners = new Set<() => void>();
  let index = 0;
  let snapshot: ModuleUiLocation;

  function normalize(path: string): string {
    const relative = path.replace(/^\//u, "");
    if (
      relative.length > 512 ||
      relative.split("/").length > 8 ||
      (relative !== "" && !/^[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*$/u.test(relative)) ||
      relative.split("/").some((segment) => segment === "." || segment === "..")
    ) {
      throw new ModuleUiNavigationError("MODULE_NAVIGATION_PATH_INVALID");
    }
    if (relative !== "" && !locate(relative)) {
      throw new ModuleUiNavigationError("MODULE_NAVIGATION_PATH_UNKNOWN");
    }
    return relative;
  }

  function locate(path: string): string | undefined {
    return pages.find((page) => path === page.path || path.startsWith(`${page.path}/`))?.id;
  }

  function refresh(): void {
    const path = entries[index] ?? "";
    snapshot = Object.freeze({ page: locate(path), path });
  }

  function emit(): void {
    refresh();
    for (const listener of [...listeners]) {
      listener();
    }
  }

  function open(path: string, replace: boolean): void {
    const next = normalize(path);
    if (replace) {
      entries[index] = next;
    } else {
      entries.splice(index + 1, entries.length, next);
      index += 1;
    }
    emit();
  }

  entries.push(options.initialPath === undefined ? "" : normalize(options.initialPath));
  refresh();

  const navigation: FakeNavigation = {
    back() {
      if (index > 0) {
        index -= 1;
        emit();
      }
    },
    get entries() {
      return entries;
    },
    forward() {
      if (index < entries.length - 1) {
        index += 1;
        emit();
      }
    },
    get index() {
      return index;
    },
    link(path): ModuleUiLink {
      const target = normalize(path);
      return {
        href: target === "" ? "/signage" : `/signage/${target}`,
        onClick(event) {
          if (
            event.button !== 0 ||
            event.metaKey ||
            event.ctrlKey ||
            event.shiftKey ||
            event.altKey
          ) {
            return;
          }
          event.preventDefault();
          open(target, false);
        },
      };
    },
    location: () => snapshot,
    navigate: (path, navigateOptions) => open(path, navigateOptions?.replace === true),
    get settings() {
      return options.settings === true
        ? {
            link: () => ({ href: "/settings/signage", onClick: () => undefined }),
            open: () => undefined,
          }
        : undefined;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    visit(path) {
      open(path, false);
    },
  };
  return navigation;
}

export interface FakeHost {
  readonly context: ModuleUiHostContext;
  /** The navigation the host gave the module, or `undefined` for a host with addressable pages. */
  readonly navigation: FakeNavigation | undefined;
  readonly requests: { method: string; path: string }[];
  /** Contributions this host published against Signage's renderer capability. */
  readonly mounted: { contributionId: string; input: unknown }[];
}

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" },
    status,
  });
}

export function errorResponse(code: string, message: string, status = 400): Response {
  return jsonResponse({ code, message }, status);
}

export interface FakeHostOptions {
  readonly permissions: readonly string[];
  readonly routes: readonly FakeHostRoute[];
  readonly contributions?: readonly ModuleContributionDescriptor[];
  readonly displayUrl?: string;
  /** The Dashboard gives a module its navigation (default: at the root). `null` is a host with no
   * addressable pages, like the display host. */
  readonly navigation?: FakeNavigation | null;
  readonly principal?: ModuleUiHostContext["principal"];
  readonly mount?: (
    options: MountModuleContributionOptions,
  ) => Promise<MountedModuleContribution> | MountedModuleContribution;
}

export function createFakeHost(options: FakeHostOptions): FakeHost {
  const requests: { method: string; path: string }[] = [];
  const mounted: { contributionId: string; input: unknown }[] = [];

  const api: ModuleUiApiClient = {
    async request(path, init) {
      const method = (init?.method ?? "GET").toUpperCase();
      const normalized = path.replace(/^\//u, "");
      requests.push({ method, path: normalized });
      for (const route of options.routes) {
        const matches =
          typeof route.path === "string"
            ? route.path === normalized.split("?")[0]
            : route.path.test(normalized);
        if (route.method === method && matches) {
          return route.respond({ init, path: normalized });
        }
      }
      return errorResponse("SIGNAGE_NOT_FOUND", "The requested resource was not found.", 404);
    },
  };

  const contributions: ModuleUiContributions = {
    list: (capabilityId) =>
      capabilityId === "signage.slide-renderer" ? (options.contributions ?? []) : [],
    async mount(mountOptions) {
      mounted.push({
        contributionId: mountOptions.contributionId,
        input: mountOptions.input,
      });
      if (options.mount) {
        return options.mount(mountOptions);
      }
      return {
        contributionId: mountOptions.contributionId,
        mounted: true,
        unmount: () => Promise.resolve(),
        update: () => Promise.resolve(),
        version: "1.0.0",
      };
    },
  };

  const navigation =
    options.navigation === null ? undefined : (options.navigation ?? createFakeNavigation());

  return {
    context: {
      api,
      contributions,
      display: {
        url: options.displayUrl ?? "https://api.example.test/display/signage",
      },
      moduleId: "signage",
      ...(navigation ? { navigation } : {}),
      permissions: {
        has: (permission) => options.permissions.includes(permission),
      },
      principal: options.principal ?? { kind: "anonymous" },
      realtime: { subscribe: () => ({ close: () => undefined }) },
    },
    mounted,
    navigation,
    requests,
  };
}

/** The settings payload every screen loads first. */
export const FAKE_SETTINGS = Object.freeze({
  crossfadeMs: 1000,
  moduleVersion: SIGNAGE_VERSION,
  nativeImageDurationMs: 7000,
  nativePresentation: {
    backgroundColor: "#000000",
    backgroundDarkened: false,
    backgroundMode: "blurred",
    blurPixels: 20,
  },
  rendererInputVersion: "1.0.0",
  timezone: "America/Chicago",
  uploads: {
    batchMaxFiles: 20,
    concurrency: 3,
    maxBytes: 26_214_400,
    maxPixels: 40_000_000,
  },
});
