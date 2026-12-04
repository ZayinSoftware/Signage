import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { type SignageApiFailure, SignageRequestError } from "./api.js";

/**
 * One loading state, used everywhere, so every panel in the dashboard fails the same way.
 *
 * The states are the ones an operator can actually act on: still loading, loaded, or failed with a
 * reason Signage itself gave. There is no fourth state for "loaded but empty" — a panel decides what
 * empty means for its own data, because "no timelines yet" and "no displays yet" are different
 * sentences.
 */
export type Loadable<Value> =
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly value: Value }
  | { readonly status: "failed"; readonly failure: SignageApiFailure };

export interface Resource<Value> {
  readonly state: Loadable<Value>;
  /** Re-reads without flashing the panel back to a spinner: the previous value stays on screen
   * until the new one arrives, which is what makes a five-second refresh bearable to look at. */
  reload(): void;
}

/**
 * The last value each Signage resource loaded, shared by every panel on the screen.
 *
 * The tabs mount only the selected panel, so without this every tab switch threw its data away,
 * flashed a spinner, and collapsed the page to its height before growing again — the "jumping" an
 * operator saw. It also let two panels disagree: activating a timeline from Playback left Timelines
 * showing the old one as inactive until a reload. Now a remounted panel starts from what was last
 * known and refreshes quietly, and a reload anywhere updates every panel reading the same resource.
 */
export interface ResourceCache {
  read(key: string): { readonly value: unknown } | undefined;
  write(key: string, value: unknown): void;
  subscribe(key: string, listener: (value: unknown) => void): () => void;
}

export function createResourceCache(): ResourceCache {
  const values = new Map<string, { readonly value: unknown }>();
  const listeners = new Map<string, Set<(value: unknown) => void>>();
  return {
    read: (key) => values.get(key),
    subscribe(key, listener) {
      const set = listeners.get(key) ?? new Set();
      set.add(listener);
      listeners.set(key, set);
      return () => {
        set.delete(listener);
        if (set.size === 0) {
          listeners.delete(key);
        }
      };
    },
    write(key, value) {
      values.set(key, { value });
      for (const listener of [...(listeners.get(key) ?? [])]) {
        listener(value);
      }
    },
  };
}

export const ResourceCacheContext = createContext<ResourceCache | undefined>(undefined);

export function useResource<Value>(
  load: () => Promise<Value>,
  dependencies: readonly unknown[],
  /** Shares this resource with every other panel that names the same key. */
  key?: string,
): Resource<Value> {
  const cache = useContext(ResourceCacheContext);
  const cached = key === undefined ? undefined : cache?.read(key);
  const [state, setState] = useState<Loadable<Value>>(
    cached === undefined
      ? { status: "loading" }
      : { status: "ready", value: cached.value as Value },
  );
  const generation = useRef(0);
  const loadRef = useRef(load);
  loadRef.current = load;

  useEffect(() => {
    if (key === undefined || !cache) {
      return;
    }
    const current = cache.read(key);
    if (current !== undefined) {
      setState({ status: "ready", value: current.value as Value });
    }
    return cache.subscribe(key, (value) => setState({ status: "ready", value: value as Value }));
  }, [cache, key]);

  const run = useCallback(() => {
    generation.current += 1;
    const token = generation.current;
    void loadRef
      .current()
      .then((value) => {
        // A response from a request the panel has already moved on from must never overwrite a
        // newer one.
        if (token !== generation.current) {
          return;
        }
        if (key !== undefined && cache) {
          // Every panel subscribed to this key, including this one, is updated by the write.
          cache.write(key, value);
        } else {
          setState({ status: "ready", value });
        }
      })
      .catch((error: unknown) => {
        if (token !== generation.current) {
          return;
        }
        setState({
          failure:
            error instanceof SignageRequestError
              ? error.failure
              : {
                  code: "SIGNAGE_REQUEST_FAILED",
                  message: "Signage could not be reached.",
                  status: 0,
                },
          status: "failed",
        });
      });
  }, [cache, key]);

  // The caller's dependency list is spread deliberately: a resource reloads when *its* inputs
  // change, which is the whole reason this takes one.
  useEffect(run, [run, ...dependencies]);

  return { reload: run, state };
}

/** A mutation with a pending flag and a sanitized failure, so a button can disable itself and a form
 * can say why a save was refused. */
export interface Action {
  readonly pending: boolean;
  readonly failure: SignageApiFailure | undefined;
  run(work: () => Promise<unknown>): void;
  clearFailure(): void;
}

export function useAction(onSettled?: () => void): Action {
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<SignageApiFailure | undefined>(undefined);
  const settled = useRef(onSettled);
  settled.current = onSettled;

  const run = useCallback((work: () => Promise<unknown>) => {
    setPending(true);
    setFailure(undefined);
    void work()
      .then(() => {
        setPending(false);
        settled.current?.();
      })
      .catch((error: unknown) => {
        setPending(false);
        setFailure(
          error instanceof SignageRequestError
            ? error.failure
            : {
                code: "SIGNAGE_REQUEST_FAILED",
                message: "Signage could not be reached.",
                status: 0,
              },
        );
      });
  }, []);

  // Stable, so a dialog can reset a stale refusal when it opens without re-running its effect on every
  // render.
  const clearFailure = useCallback(() => setFailure(undefined), []);
  return { clearFailure, failure, pending, run };
}

/** Re-renders on an interval, so a countdown or a "last seen" reads correctly without every panel
 * inventing its own timer. Paused when the interval is zero. */
export function useTick(intervalMs: number): number {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (intervalMs <= 0) {
      return;
    }
    const handle = setInterval(() => setTick((value) => value + 1), intervalMs);
    return () => clearInterval(handle);
  }, [intervalMs]);
  return tick;
}
