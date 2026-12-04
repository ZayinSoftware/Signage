import type { ModuleUiLocation, ModuleUiNavigation } from "@ekklesia/module-ui-sdk";
import { useCallback, useEffect, useSyncExternalStore } from "react";

/**
 * Which Signage screen a route shows (manifest v9, platform ADR 0063).
 *
 * The Dashboard owns the address bar and the sidebar; Signage owns what a route renders. So this file
 * is only the mapping between the two: it never builds an address, never reads `window`, and never
 * draws a navigation control. Every path it names is relative to Signage's own root, and the
 * host refuses any it does not recognise.
 */

/** Every screen Signage has. `playback` is the landing view and is never declared as a page. */
export type SignagePageId = "playback" | "timelines" | "images" | "displays";

/** What `/signage` shows: the operator's live view, and the screen Signage has always opened on. It is
 * the module's root, not a declared page, so it has exactly one address (ADR 0063). */
export const SIGNAGE_LANDING_PAGE: SignagePageId = "playback";

/**
 * The pages `ekklesia.module.json` declares under `navigation.pages`, by the same `id` and `path`.
 * `tests/manifest.test.ts` holds the two equal, so a page cannot be declared without a screen to
 * show or shown without being declared.
 */
export const SIGNAGE_DECLARED_PAGES: readonly {
  readonly id: Exclude<SignagePageId, "playback">;
  readonly path: string;
}[] = Object.freeze([
  { id: "timelines", path: "timelines" },
  { id: "images", path: "images" },
  { id: "displays", path: "displays" },
]);

const ROOT_LOCATION: ModuleUiLocation = Object.freeze({ page: undefined, path: "" });
const NEVER_CHANGES = (): (() => void) => () => undefined;

/** The screen a location shows, and the one path that spells it. */
export function resolveSignagePage(location: ModuleUiLocation): {
  readonly page: SignagePageId;
  readonly canonicalPath: string;
} {
  const declared = SIGNAGE_DECLARED_PAGES.find((page) => page.id === location.page);
  return declared
    ? { canonicalPath: declared.path, page: declared.id }
    : { canonicalPath: "", page: SIGNAGE_LANDING_PAGE };
}

/**
 * Where the module is now, re-rendering when the host moves it: a sidebar link, Back or Forward, or
 * a deep link. The module stays mounted throughout, so nothing it holds is discarded by a move.
 *
 * A host with no addressable pages omits `navigation` (the display host, a standalone host). Signage
 * then shows its landing view and nothing else; it has no router of its own to fall back on.
 */
export function useModuleLocation(navigation: ModuleUiNavigation | undefined): ModuleUiLocation {
  const subscribe = useCallback(
    (listener: () => void) => (navigation ? navigation.subscribe(listener) : NEVER_CHANGES()),
    [navigation],
  );
  const snapshot = useCallback(
    () => (navigation ? navigation.location() : ROOT_LOCATION),
    [navigation],
  );
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

/**
 * Respells a route that is valid for the host but that Signage has no screen for — a path beneath a
 * page (`timelines/anything`), which the contract allows a module to own as a detail view and Signage
 * has none of. The current history entry is corrected rather than another added, so Back does not
 * return to the respelled address.
 */
export function useCanonicalRoute(
  navigation: ModuleUiNavigation | undefined,
  location: ModuleUiLocation,
  canonicalPath: string,
): void {
  useEffect(() => {
    if (navigation && location.path !== canonicalPath) {
      navigation.navigate(canonicalPath, { replace: true });
    }
  }, [navigation, location.path, canonicalPath]);
}
