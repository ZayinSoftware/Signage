import { act as reactAct } from "react";

/**
 * React's `act`, for tests that cannot leak into the next test after a timeout.
 *
 * Vitest does not stop a test that times out. It moves on, and the test's body keeps running. Its
 * `act` calls then overlap the next test's, React holds the next test's renders back until the
 * outer `act` ends, and every later test in the file sees an empty screen. One slow test reports as
 * a dozen failures (issue #41).
 *
 * A file that uses this calls `beginSteps()` in `beforeEach` and `await endSteps(teardown)` in
 * `afterEach`. Between the two, every step is refused, and a step that was in flight when its test
 * ended is waited for and then throws. Either way, the abandoned test stops before the next begins.
 */

let accepting = false;
let generation = 0;
const inFlight = new Set<Promise<void>>();

function abandoned(): Error {
  return new Error("This test already ended (it timed out), so its remaining steps are stopped.");
}

export async function act(work: () => unknown): Promise<void> {
  if (!accepting) {
    throw abandoned();
  }
  const started = generation;
  const running = reactAct(async () => {
    await work();
  });
  inFlight.add(running);
  try {
    await running;
  } finally {
    inFlight.delete(running);
  }
  if (started !== generation) {
    throw abandoned();
  }
}

export function beginSteps(): void {
  accepting = true;
}

/**
 * Ends the test's steps, then runs its teardown.
 *
 * Any step still in flight is waited for first: one that waits on a long timer holds its `act` open
 * until the timer fires. When it finishes it sees that its test has ended, and throws. Only then does
 * the teardown (such as unmounting the root) run, in React's own `act`. A step that never finishes
 * fails this hook at `hookTimeout` rather than silently spoiling the tests after it.
 */
export async function endSteps(teardown: () => void = () => undefined): Promise<void> {
  accepting = false;
  generation += 1;
  await Promise.allSettled([...inFlight]);
  await new Promise((resolve) => setTimeout(resolve, 0));
  await reactAct(async () => {
    teardown();
  });
}
