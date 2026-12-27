/**
 * The `signage.content-providers` contract, version 1 (ADR 0002).
 *
 * This is the seam every future content module reaches Signage through: Announcements, Scripture,
 * Trivia, and anything else a church installs. It is the one contract in this repository with
 * implementations Signage's authors will never see, so it is written to be implementable from the
 * documentation alone.
 *
 * ## A provider does not import this file
 *
 * Modules are independently installed peers, and `pnpm boundaries` refuses a module that imports
 * another module. A provider therefore resolves the capability, receives an `unknown`
 * implementation, and casts it to **its own local copy** of these declarations — which is what keeps
 * the two modules independently versioned and separately releasable. `docs/provider-contract.md`
 * publishes the shapes for exactly that purpose.
 *
 * ## Signage validates what it receives, always
 *
 * Everything crossing this boundary is validated before it is believed: registrations, resolutions,
 * payloads, and durations. A provider is trusted code in the same process, so this is not a sandbox
 * — it is the difference between one module's bug staying one module's bug and a malformed value
 * reaching a television.
 */

/** The contract version Signage implements. 1.1.0 added pictures, and names for a provider and its
 * items (ADR 0018). All are optional, so a provider written against 1.0.0 is unchanged. */
export const SIGNAGE_PROVIDER_CONTRACT_VERSION = "1.1.0";

/** Major-version compatibility: a provider written against `1.x` works, `2.x` does not. Stated as a
 * predicate rather than a range string so no semantic-version parser has to cross this boundary. */
export function isSupportedProviderContractVersion(version: string): boolean {
  return /^1\.\d+\.\d+$/u.test(version);
}

export type SignageJsonValue =
  | boolean
  | number
  | string
  | null
  | readonly SignageJsonValue[]
  | { readonly [key: string]: SignageJsonValue };

/** The audience key of the base channel every group has. A provider that offers nothing
 * audience-specific returns exactly one variant, under this key. */
export const SIGNAGE_DEFAULT_AUDIENCE_KEY = "default";

/** One of a provider's own sources, as an operator picks it in the timeline editor. */
export interface SignageProviderSourceDescriptor {
  /** The provider's own identity for this source. Opaque to Signage. */
  readonly id: string;
  /** What an operator sees. Signage stores a copy so the editor still reads sensibly when the
   * provider is temporarily not running. */
  readonly label: string;
  readonly description?: string;
}

/** One specific item, so an operator can pin it into a slot. */
export interface SignageProviderItemDescriptor {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  /** When this item stops being available, as an absolute ISO 8601 instant. */
  readonly availableUntil?: string | null;
}

/** One audience's rendering of one logical selection. */
export interface SignageProviderVariant {
  /** `null` — or {@link SIGNAGE_DEFAULT_AUDIENCE_KEY} — is the default every channel falls back to. */
  readonly audienceKey: string | null;
  /** Structured, finite JSON. Signage validates that it *is* JSON and never what it means. */
  readonly payload: SignageJsonValue;
}

/** One picture an item is drawn with (contract 1.1.0, ADR 0018). A name for bytes, never an address:
 * a resolution is stored and replayed, and an address stops working. */
export interface SignageProviderPicture {
  /** The provider's own name for the picture. With {@link revision} it always means the same bytes,
   * across every item of this provider, which is what lets a display keep one copy of them. */
  readonly key: string;
  /** Changes whenever the bytes change. */
  readonly revision: string;
  /** In pixels, so a renderer can lay the slide out before the picture is decoded. */
  readonly width: number;
  readonly height: number;
}

/** What Signage asks for when a display needs a picture's bytes. */
export interface SignageProviderPictureRequest {
  readonly itemId: string;
  readonly key: string;
  readonly revision: string;
}

/** A temporary read address for one picture: what the platform's `createReadUrl` returns, as it is. */
export interface SignageProviderPictureAddress {
  readonly url: string;
}

/**
 * What a provider hands back for one slot occurrence: **one logical item**, never one per channel.
 *
 * Resolving once and deriving variants is what keeps every channel in a group on the same slide with
 * the same deadline, and what makes an audience a rendering rather than a second program (ADR 0004).
 */
export interface SignageProviderResolution {
  /** The provider's own stable identity for this content. */
  readonly itemId: string;
  /** Changes whenever the payload changes and the item stays the same thing. */
  readonly itemRevision: string;
  /** What staff see this item called, such as its title. Shown in the Dashboard, never on a screen.
   * Without it, its id. */
  readonly label?: string;
  /** Overrides this provider's default duration for this one item. */
  readonly durationMs?: number;
  /** When this selection stops being valid, as an absolute ISO 8601 instant. */
  readonly availableUntil?: string | null;
  /** This item is explicitly gone. Signage removes it at the next safe reconciliation boundary
   * rather than immediately, so a screen does not cut mid-slide. */
  readonly withdrawn?: boolean;
  /** Presentation values the provider supplies to its **own** renderer. Opaque to Signage, which
   * never interprets, merges, or overrides them. */
  readonly presentation?: SignageJsonValue;
  /** Every picture any variant draws, which a payload names by key. Needs `readPicture`. */
  readonly pictures?: readonly SignageProviderPicture[];
  /** At least the default variant. */
  readonly variants: readonly SignageProviderVariant[];
}

/** What Signage tells a provider when it asks for the next item. Deliberately nothing more: a
 * provider is already running in this process, and what it needs from Signage is *when*. */
export interface SignageProviderResolveRequest {
  /** Stable and opaque. Every slot referencing one source instance passes the same value, which is
   * what makes five Announcement slots one rotation rather than five (ADR 0003). */
  readonly selectionScopeId: string;
  /** Which of the provider's own sources is being asked. */
  readonly sourceId: string;
  readonly timelineId: string;
  readonly channelGroupId: string;
  /** Every audience channel in the group, in a stable order. */
  readonly audienceKeys: readonly string[];
  /** The instant being resolved for, as an absolute ISO 8601 instant. */
  readonly at: string;
  /** The installation's IANA zone, for a provider whose availability is calendar-shaped. */
  readonly timezone: string;
}

/** What Signage tells a provider when it wants one already-known item resolved again — a pinned
 * slot's item, or a live refresh of what is currently on screen. */
export interface SignageProviderRefreshRequest
  extends Omit<SignageProviderResolveRequest, "sourceId" | "selectionScopeId"> {
  readonly itemId: string;
  /** Present when the item came from a source; absent for a pinned item. */
  readonly sourceId?: string;
  readonly selectionScopeId?: string;
}

export interface SignageProviderDiscoveryRequest {
  readonly at: string;
  readonly timezone: string;
}

/** The renderer a provider's content is drawn by: a browser contribution the platform publishes
 * against Signage's `signage.slide-renderer` capability (ADR 0041). Signage never imports it; its
 * display asks the host to mount it by id. */
export interface SignageProviderRenderer {
  readonly contributionId: string;
  readonly contributionVersion: string;
}

/**
 * What a provider module passes to `register`.
 *
 * Every function may reject or throw. Signage bounds each call with a deadline, catches everything,
 * and converts the outcome into one of three answers — nothing available, explicitly withdrawn, or
 * temporarily failed — which is the distinction the whole failure model rests on (ADR 0002).
 */
export interface SignageProviderRegistration {
  readonly providerId: string;
  readonly providerVersion: string;
  /** Which version of this contract the provider was written against. */
  readonly contractVersion: string;
  /** What people see this provider called. Without it, its id. */
  readonly displayName?: string;
  readonly renderer: SignageProviderRenderer;
  /** How long this provider's content is shown when no slot overrides it. */
  readonly defaultDurationMs: number;
  listSources(
    request: SignageProviderDiscoveryRequest,
  ):
    | Promise<readonly SignageProviderSourceDescriptor[]>
    | readonly SignageProviderSourceDescriptor[];
  /** Optional. Without it, an operator cannot pin one of this provider's items. */
  listItems?(
    request: SignageProviderDiscoveryRequest & { readonly sourceId?: string },
  ): Promise<readonly SignageProviderItemDescriptor[]> | readonly SignageProviderItemDescriptor[];
  /** **The only call that advances anything.** `null` means nothing is available for this source
   * right now, and Signage skips the slot immediately with no error and no slate. */
  resolveNext(
    request: SignageProviderResolveRequest,
  ): Promise<SignageProviderResolution | null> | SignageProviderResolution | null;
  /** Re-resolves one already-known item without advancing. */
  refresh(
    request: SignageProviderRefreshRequest,
  ): Promise<SignageProviderResolution | null> | SignageProviderResolution | null;
  /** Optional. A fresh address for one of the provider's pictures, or `null` when it has none now.
   * Asked while Signage answers a display, for every picture that display may show, so it only
   * mints an address: it changes nothing and reads no bytes. */
  readPicture?(
    request: SignageProviderPictureRequest,
  ): Promise<SignageProviderPictureAddress | null> | SignageProviderPictureAddress | null;
}

/** What a provider may tell Signage has changed. A **notification**, never a command: Signage
 * decides what to refresh and when, and nothing here can skip a slot or move a deadline. */
export interface SignageProviderInvalidation {
  /** Limits the notification to one of the provider's sources. */
  readonly sourceId?: string;
  /** Limits it to one item — a cancelled event, a changed countdown. */
  readonly itemId?: string;
}

/** What `register` returns. Held by the provider module and released in its own `stop` hook. */
export interface SignageProviderHandle {
  /** Idempotent. Unregistering an already-unregistered provider is a no-op, which is what makes a
   * rollback after a partially completed `start` safe. */
  unregister(): void;
  /** Notifies Signage that something it already resolved may have changed. Never throws for a
   * provider that has been unregistered — a late notification from a module being torn down is
   * ordinary, not an error. */
  invalidate(change?: SignageProviderInvalidation): void;
}

/** The capability implementation Signage provides as `signage.content-providers`. */
export interface SignageContentProviderCapability {
  readonly contractVersion: string;
  /** Takes `unknown` deliberately: the caller is another module with its own copy of these types,
   * and Signage validates the value rather than trusting a structural type it cannot enforce across
   * a module boundary. */
  register(registration: unknown): SignageProviderHandle;
}
