import { describe, expect, it } from "vitest";
import configuration from "../vitest.config.js";

/**
 * Signage's tests must not run on Vitest's 5 s default limit. On the shared CI runner under load, a
 * browser test that takes a tenth of a second alone took over 5 s and failed correct code (issue
 * #41), and a failed `test` check also skips the integration legs. A limit must still exist, so a
 * hang fails instead of holding the runner.
 */

const MINIMUM_MS = 30_000;
const MAXIMUM_MS = 10 * 60_000;

describe("test time limits", () => {
  it.each([
    "testTimeout",
    "hookTimeout",
  ] as const)("%s is generous enough for a loaded runner but still catches a hang", (setting) => {
    const limit = configuration.test?.[setting];
    expect(limit, `vitest.config.ts must set ${setting}`).toBeTypeOf("number");
    expect(limit).toBeGreaterThanOrEqual(MINIMUM_MS);
    expect(limit).toBeLessThanOrEqual(MAXIMUM_MS);
  });
});
