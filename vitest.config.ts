import { defineConfig } from "vitest/config";

/**
 * Signage's own test configuration.
 *
 * It names both `.test.ts` and `.test.tsx` explicitly, because this module's browser tests are `.tsx`
 * — they mount real React — and a test that is silently not run is the worst possible failure mode
 * for a test suite. An empty run fails rather than passes. `tests/test-timeouts.test.ts` keeps the time
 * limits below from being lowered or switched off by accident.
 */
export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts", "tests/**/*.test.tsx"],
    passWithNoTests: false,
    // The browser tests mount real React and settle it over many turns of the event loop. Alone they
    // take well under a second, but on the shared CI runner under load they took over 5 s, Vitest's
    // default, and failed correct code (issue #41; Ekklesia hit the same in its issue #114). A hang is
    // still caught, a minute later.
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
