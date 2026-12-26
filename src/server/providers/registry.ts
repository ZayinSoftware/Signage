import type {
  SignageContentProviderCapability,
  SignageJsonValue,
  SignageProviderDiscoveryRequest,
  SignageProviderHandle,
  SignageProviderInvalidation,
  SignageProviderItemDescriptor,
  SignageProviderPictureRequest,
  SignageProviderRefreshRequest,
  SignageProviderRegistration,
  SignageProviderResolveRequest,
  SignageProviderSourceDescriptor,
} from "./contract.js";
import { SIGNAGE_PROVIDER_CONTRACT_VERSION } from "./contract.js";
import {
  type ParsedProviderResolution,
  parseItemDescriptors,
  parsePictureAddress,
  parseProviderRegistration,
  parseProviderResolution,
  parseSourceDescriptors,
  SignageProviderError,
  type SignageProviderErrorCode,
} from "./validation.js";

/**
 * The live registry of content providers.
 *
 * **In memory only, deliberately.** A registration is a running fact, not a stored one: a provider
 * that is uninstalled or disabled leaves no row behind claiming it exists, and Signage never
 * enumerates provider *modules* — only whatever registered itself while running.
 *
 * Every call out to a provider goes through {@link callProvider}: a deadline, a `catch`, and
 * validation of what came back. A provider cannot crash the Signage runtime, hang playback, corrupt
 * a selection, or put its own words on a screen or in a log.
 */

/** What management sees about one provider. Everything here is either the provider's own declared
 * identity or a count Signage itself kept — never a provider message or a caught exception. */
export interface SignageProviderHealth {
  readonly providerId: string;
  /** What people see it called, when it says. */
  readonly displayName: string | null;
  readonly providerVersion: string;
  readonly contractVersion: string;
  readonly renderer: { readonly contributionId: string; readonly contributionVersion: string };
  readonly defaultDurationMs: number;
  readonly registeredAt: string;
  readonly consecutiveFailures: number;
  readonly lastFailureCode: SignageProviderErrorCode | null;
  readonly lastFailureAt: string | null;
  readonly lastSuccessAt: string | null;
}

/** What Signage does when a provider says something it already resolved may have changed. The
 * registry only *reports* the notification; deciding what to refresh, and when, belongs to
 * playback, which is the only thing that knows what is on screen. */
export type SignageInvalidationListener = (notice: {
  readonly providerId: string;
  readonly sourceId?: string;
  readonly itemId?: string;
}) => void;

export interface SignageProviderRegistryOptions {
  /** How long one provider call may take. Signage's own operator setting. */
  readonly timeoutMs: number;
  readonly now?: () => Date;
  readonly onInvalidate?: SignageInvalidationListener;
  /** A provider can be asked from now on. Modules start one after another, so a provider often
   * registers after playback has already looked for it. */
  readonly onRegister?: (providerId: string) => void;
}

interface RegisteredProvider {
  readonly registration: SignageProviderRegistration;
  readonly registeredAt: Date;
  consecutiveFailures: number;
  lastFailureCode: SignageProviderErrorCode | null;
  lastFailureAt: Date | null;
  lastSuccessAt: Date | null;
  active: boolean;
}

export interface SignageProviderRegistry {
  /** The capability implementation handed to `capabilities.provide`. */
  readonly capability: SignageContentProviderCapability;
  /** Every currently registered provider, in a stable order. */
  health(): readonly SignageProviderHealth[];
  has(providerId: string): boolean;
  rendererFor(providerId: string): SignageProviderHealth["renderer"] | undefined;
  defaultDurationMs(providerId: string): number | undefined;
  listSources(
    providerId: string,
    request: SignageProviderDiscoveryRequest,
  ): Promise<readonly SignageProviderSourceDescriptor[]>;
  listItems(
    providerId: string,
    request: SignageProviderDiscoveryRequest & { readonly sourceId?: string },
  ): Promise<readonly SignageProviderItemDescriptor[]>;
  /** A fresh read address for one picture, or `undefined` when the provider has none to give now:
   * it is not registered, it is not answering, or the picture is gone. */
  readPicture(
    providerId: string,
    request: SignageProviderPictureRequest,
  ): Promise<string | undefined>;
  resolveNext(
    providerId: string,
    request: SignageProviderResolveRequest,
  ): Promise<ProviderCallOutcome>;
  refresh(providerId: string, request: SignageProviderRefreshRequest): Promise<ProviderCallOutcome>;
  /** Releases every registration. Used when Signage itself stops. */
  clear(): void;
}

/**
 * The three answers a resolution call can produce, kept distinct all the way up (ADR 0002).
 *
 * Collapsing them would be this design's biggest mistake: an empty pool would show an error, and a
 * provider restart would clear the screen.
 */
export type ProviderCallOutcome =
  /** The provider answered. `resolution` is `null` when nothing is available right now. */
  | { readonly kind: "resolved"; readonly resolution: ParsedProviderResolution | null }
  /** The provider is not registered at all — uninstalled, disabled, or still starting. */
  | { readonly kind: "unregistered" }
  /** The provider threw, rejected, timed out, or returned something unusable. Temporary. */
  | { readonly kind: "failed"; readonly code: SignageProviderErrorCode };

export function createProviderRegistry(
  options: SignageProviderRegistryOptions,
): SignageProviderRegistry {
  const now = options.now ?? (() => new Date());
  const providers = new Map<string, RegisteredProvider>();

  function recordSuccess(entry: RegisteredProvider): void {
    entry.consecutiveFailures = 0;
    entry.lastFailureCode = null;
    entry.lastSuccessAt = now();
  }

  function recordFailure(entry: RegisteredProvider, code: SignageProviderErrorCode): void {
    entry.consecutiveFailures += 1;
    entry.lastFailureCode = code;
    entry.lastFailureAt = now();
  }

  /**
   * One bounded, sanitized call into a provider.
   *
   * The deadline is what stops a provider that hangs from stopping a channel group: playback is
   * serialized per group, so a call that never settles would freeze the wall. The timer never
   * rejects the provider's own promise — a late answer is simply ignored, because cancelling
   * another module's work is not something this contract can express.
   */
  async function callProvider<Result>(
    entry: RegisteredProvider,
    invoke: () => Promise<Result> | Result,
  ): Promise<{ ok: true; value: Result } | { ok: false; code: SignageProviderErrorCode }> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const value = await Promise.race([
        Promise.resolve().then(invoke),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new SignageProviderError("SIGNAGE_PROVIDER_UNAVAILABLE")),
            options.timeoutMs,
          );
          timer.unref?.();
        }),
      ]);
      recordSuccess(entry);
      return { ok: true, value };
    } catch (error) {
      // Whatever the provider threw is discarded here. Its message, stack, and cause never reach a
      // log, a response, or a screen.
      const code =
        error instanceof SignageProviderError && error.code === "SIGNAGE_PROVIDER_RESULT_INVALID"
          ? "SIGNAGE_PROVIDER_RESULT_INVALID"
          : "SIGNAGE_PROVIDER_UNAVAILABLE";
      recordFailure(entry, code);
      return { code, ok: false };
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  /** Turns what a provider returned into an outcome. */
  function outcomeOf(entry: RegisteredProvider, value: unknown): ProviderCallOutcome {
    try {
      const resolution = parseProviderResolution(value);
      if (resolution?.pictures.length && !entry.registration.readPicture) {
        // Pictures nobody can fetch: said here, where it is made, not by a slide that never draws.
        throw new SignageProviderError("SIGNAGE_PROVIDER_RESULT_INVALID");
      }
      return { kind: "resolved", resolution };
    } catch {
      recordFailure(entry, "SIGNAGE_PROVIDER_RESULT_INVALID");
      return { code: "SIGNAGE_PROVIDER_RESULT_INVALID", kind: "failed" };
    }
  }

  function active(providerId: string): RegisteredProvider | undefined {
    const entry = providers.get(providerId);
    return entry?.active === true ? entry : undefined;
  }

  const capability: SignageContentProviderCapability = Object.freeze({
    contractVersion: SIGNAGE_PROVIDER_CONTRACT_VERSION,

    register(value: unknown): SignageProviderHandle {
      const registration = parseProviderRegistration(value);
      const existing = providers.get(registration.providerId);
      if (existing?.active === true) {
        throw new SignageProviderError("SIGNAGE_PROVIDER_DUPLICATE", registration.providerId);
      }

      const entry: RegisteredProvider = {
        active: true,
        consecutiveFailures: 0,
        lastFailureAt: null,
        lastFailureCode: null,
        lastSuccessAt: null,
        registeredAt: now(),
        registration,
      };
      providers.set(registration.providerId, entry);
      options.onRegister?.(registration.providerId);

      return Object.freeze({
        invalidate(change?: SignageProviderInvalidation): void {
          // A late notification from a module being torn down is ordinary, not an error.
          if (!entry.active) {
            return;
          }
          options.onInvalidate?.({
            providerId: registration.providerId,
            ...(typeof change?.sourceId === "string" ? { sourceId: change.sourceId } : {}),
            ...(typeof change?.itemId === "string" ? { itemId: change.itemId } : {}),
          });
        },
        unregister(): void {
          // Idempotent, which is what makes a rollback after a partially completed `start` safe:
          // the hook that failed runs its own cleanup, and reverse-order shutdown runs it again.
          if (!entry.active) {
            return;
          }
          entry.active = false;
          providers.delete(registration.providerId);
        },
      });
    },
  });

  return {
    capability,

    clear(): void {
      for (const entry of providers.values()) {
        entry.active = false;
      }
      providers.clear();
    },

    defaultDurationMs(providerId: string): number | undefined {
      return active(providerId)?.registration.defaultDurationMs;
    },

    has(providerId: string): boolean {
      return active(providerId) !== undefined;
    },

    health(): readonly SignageProviderHealth[] {
      return [...providers.values()]
        .filter((entry) => entry.active)
        .map((entry) => ({
          consecutiveFailures: entry.consecutiveFailures,
          contractVersion: entry.registration.contractVersion,
          defaultDurationMs: entry.registration.defaultDurationMs,
          displayName: entry.registration.displayName ?? null,
          lastFailureAt: entry.lastFailureAt?.toISOString() ?? null,
          lastFailureCode: entry.lastFailureCode,
          lastSuccessAt: entry.lastSuccessAt?.toISOString() ?? null,
          providerId: entry.registration.providerId,
          providerVersion: entry.registration.providerVersion,
          registeredAt: entry.registeredAt.toISOString(),
          renderer: {
            contributionId: entry.registration.renderer.contributionId,
            contributionVersion: entry.registration.renderer.contributionVersion,
          },
        }))
        .sort((left, right) => left.providerId.localeCompare(right.providerId));
    },

    async listItems(
      providerId: string,
      request: SignageProviderDiscoveryRequest & { readonly sourceId?: string },
    ): Promise<readonly SignageProviderItemDescriptor[]> {
      const entry = active(providerId);
      if (!entry?.registration.listItems) {
        return [];
      }
      const listItems = entry.registration.listItems.bind(entry.registration);
      const result = await callProvider(entry, () => listItems(request));
      if (!result.ok) {
        return [];
      }
      try {
        return parseItemDescriptors(result.value);
      } catch {
        recordFailure(entry, "SIGNAGE_PROVIDER_RESULT_INVALID");
        return [];
      }
    },

    async listSources(
      providerId: string,
      request: SignageProviderDiscoveryRequest,
    ): Promise<readonly SignageProviderSourceDescriptor[]> {
      const entry = active(providerId);
      if (!entry) {
        return [];
      }
      const listSources = entry.registration.listSources.bind(entry.registration);
      const result = await callProvider(entry, () => listSources(request));
      if (!result.ok) {
        return [];
      }
      try {
        return parseSourceDescriptors(result.value);
      } catch {
        recordFailure(entry, "SIGNAGE_PROVIDER_RESULT_INVALID");
        return [];
      }
    },

    async readPicture(
      providerId: string,
      request: SignageProviderPictureRequest,
    ): Promise<string | undefined> {
      const entry = active(providerId);
      if (!entry?.registration.readPicture) {
        return undefined;
      }
      const readPicture = entry.registration.readPicture.bind(entry.registration);
      const result = await callProvider(entry, () => readPicture(request));
      if (!result.ok) {
        return undefined;
      }
      try {
        return parsePictureAddress(result.value) ?? undefined;
      } catch {
        recordFailure(entry, "SIGNAGE_PROVIDER_RESULT_INVALID");
        return undefined;
      }
    },

    async refresh(
      providerId: string,
      request: SignageProviderRefreshRequest,
    ): Promise<ProviderCallOutcome> {
      const entry = active(providerId);
      if (!entry) {
        return { kind: "unregistered" };
      }
      const refresh = entry.registration.refresh.bind(entry.registration);
      const result = await callProvider(entry, () => refresh(request));
      if (!result.ok) {
        return { code: result.code, kind: "failed" };
      }
      return outcomeOf(entry, result.value);
    },

    rendererFor(providerId: string): SignageProviderHealth["renderer"] | undefined {
      const entry = active(providerId);
      return entry
        ? {
            contributionId: entry.registration.renderer.contributionId,
            contributionVersion: entry.registration.renderer.contributionVersion,
          }
        : undefined;
    },

    async resolveNext(
      providerId: string,
      request: SignageProviderResolveRequest,
    ): Promise<ProviderCallOutcome> {
      const entry = active(providerId);
      if (!entry) {
        return { kind: "unregistered" };
      }
      const resolveNext = entry.registration.resolveNext.bind(entry.registration);
      const result = await callProvider(entry, () => resolveNext(request));
      if (!result.ok) {
        return { code: result.code, kind: "failed" };
      }
      return outcomeOf(entry, result.value);
    },
  };
}

export type { SignageJsonValue };
