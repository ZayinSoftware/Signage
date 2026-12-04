// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { act, beginSteps, endSteps } from "./support/react-steps.js";

/**
 * The guard that keeps one timed-out browser test from failing every test after it (issue #41).
 *
 * A timed-out test's body keeps running; these drive the guard directly, as that abandoned body and
 * the hooks around it would, so no test here has to time out on purpose.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("browser test steps", () => {
  it("runs a step while its test is running", async () => {
    beginSteps();
    let ran = false;
    await act(async () => {
      ran = true;
    });
    await endSteps();
    expect(ran).toBe(true);
  });

  it("refuses a step once its test has ended", async () => {
    beginSteps();
    await endSteps();
    let ran = false;
    await expect(
      act(async () => {
        ran = true;
      }),
    ).rejects.toThrow("already ended");
    expect(ran).toBe(false);
  });

  it("waits for a step in flight, stops it, and only then tears down", async () => {
    beginSteps();
    const order: string[] = [];
    const abandoned = act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      order.push("step finished");
    });
    const outcome = abandoned.then(
      () => "continued",
      (error: Error) => error.message,
    );

    await endSteps(() => order.push("teardown"));

    expect(order).toEqual(["step finished", "teardown"]);
    expect(await outcome).toContain("already ended");
  });

  it("lets the next test's steps run after the last one ended", async () => {
    beginSteps();
    await endSteps();
    beginSteps();
    let ran = false;
    await act(async () => {
      ran = true;
    });
    await endSteps();
    expect(ran).toBe(true);
  });
});
