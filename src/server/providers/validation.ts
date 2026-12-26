import type {
  SignageJsonValue,
  SignageProviderItemDescriptor,
  SignageProviderPicture,
  SignageProviderRegistration,
  SignageProviderSourceDescriptor,
  SignageProviderVariant,
} from "./contract.js";
import { isSupportedProviderContractVersion, SIGNAGE_DEFAULT_AUDIENCE_KEY } from "./contract.js";

/**
 * Everything crossing the provider boundary is validated here, before it is believed.
 *
 * A provider is trusted code in the same process, so this is not a sandbox and never claims to be.
 * It is the difference between one module's bug staying one module's bug and a malformed value
 * reaching a television — a `NaN` duration that makes a slide last forever, a cyclic payload that
 * cannot be stored, an unbounded string that fills a realtime frame.
 *
 * Every rejection is a stable code carrying **nothing of the rejected value**.
 */

export const SIGNAGE_PROVIDER_ERROR_CODES = [
  /** The registration is not the shape this contract accepts. */
  "SIGNAGE_PROVIDER_REGISTRATION_INVALID",
  /** The provider was written against a contract version Signage does not implement. */
  "SIGNAGE_PROVIDER_CONTRACT_UNSUPPORTED",
  /** A provider with this id is already registered. */
  "SIGNAGE_PROVIDER_DUPLICATE",
  /** The provider returned something this contract does not accept. */
  "SIGNAGE_PROVIDER_RESULT_INVALID",
  /** The provider threw, rejected, or exceeded its deadline. Temporary by definition. */
  "SIGNAGE_PROVIDER_UNAVAILABLE",
] as const;

export type SignageProviderErrorCode = (typeof SIGNAGE_PROVIDER_ERROR_CODES)[number];

const providerErrorMessages: Readonly<Record<SignageProviderErrorCode, string>> = Object.freeze({
  SIGNAGE_PROVIDER_CONTRACT_UNSUPPORTED:
    "This content provider was written against an unsupported contract version.",
  SIGNAGE_PROVIDER_DUPLICATE: "A content provider with this identifier is already registered.",
  SIGNAGE_PROVIDER_REGISTRATION_INVALID: "The content provider registration is not valid.",
  SIGNAGE_PROVIDER_RESULT_INVALID: "The content provider returned an unusable result.",
  SIGNAGE_PROVIDER_UNAVAILABLE: "The content provider could not be reached.",
});

/** Carries a code and, at most, a value the **provider itself supplied as its own identity** — never
 * its payload, its exception, or anything of the host's. */
export class SignageProviderError extends Error {
  readonly code: SignageProviderErrorCode;
  readonly providerId?: string;

  constructor(code: SignageProviderErrorCode, providerId?: string) {
    super(providerErrorMessages[code]);
    this.name = "SignageProviderError";
    this.code = code;
    if (providerId !== undefined) {
      this.providerId = providerId;
    }
    this.stack = `${this.name}: ${this.message}`;
  }
}

/** Signage's own bounds on what a provider may hand back. They exist so one provider cannot make a
 * realtime frame, a database row, or a slide duration unusable for everything else. */
export const SIGNAGE_PROVIDER_LIMITS = Object.freeze({
  /** A slide shorter than a second is a flicker; one longer than an hour is a static hold. */
  maxDurationMs: 3_600_000,
  /** One selection's payloads, serialized. Well inside the platform's 64 KiB realtime ceiling even
   * before Signage decides to deliver large state over HTTP instead. */
  maxPayloadBytes: 32 * 1024,
  /** Discovery is a picker, not a catalogue. */
  maxDiscoveryResults: 500,
  maxIdentifierLength: 200,
  maxLabelLength: 200,
  /** Every display keeps the pictures of every recent selection, so an item has a few, not many. */
  maxPictures: 4,
  maxPicturePixels: 20_000,
  maxPictureUrlLength: 4096,
  maxRevisionLength: 128,
  maxVariants: 16,
  minDurationMs: 1000,
});

const IDENTIFIER = /^[\w][\w.:-]*$/u;
const SEMANTIC_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-.]+)?$/u;

function isBoundedString(value: unknown, maxLength: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maxLength;
}

function isIdentifier(value: unknown): value is string {
  return (
    isBoundedString(value, SIGNAGE_PROVIDER_LIMITS.maxIdentifierLength) && IDENTIFIER.test(value)
  );
}

function isFunction(value: unknown): boolean {
  return typeof value === "function";
}

/**
 * Whether a value is genuinely JSON-serializable, checked structurally rather than by attempting
 * `JSON.stringify` and hoping.
 *
 * `undefined`, a function, a `Symbol`, a `Date`, a class instance, a cycle, `NaN`, and `Infinity`
 * all either vanish or throw on the way to storage or a browser, and the failure would surface far
 * from the provider that caused it. The walk is bounded, so a cycle is caught rather than followed.
 */
export function isFiniteJson(value: unknown, seen = new Set<object>()): value is SignageJsonValue {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return true;
  }
  if (typeof value === "number") {
    return Number.isFinite(value);
  }
  if (typeof value !== "object") {
    return false;
  }
  if (seen.has(value)) {
    return false;
  }
  seen.add(value);
  const isArray = Array.isArray(value);
  if (!isArray && Object.getPrototypeOf(value) !== Object.prototype) {
    return false;
  }
  const entries = isArray ? value : Object.values(value);
  const valid = entries.every((entry) => isFiniteJson(entry, seen));
  seen.delete(value);
  return valid;
}

function jsonByteLength(value: SignageJsonValue): number {
  return new TextEncoder().encode(JSON.stringify(value) ?? "").length;
}

function isInstantOrNull(value: unknown): value is string | null | undefined {
  if (value === undefined || value === null) {
    return true;
  }
  if (typeof value !== "string") {
    return false;
  }
  // Absolute instants only. An ambiguous local timestamp is refused rather than guessed at.
  return !Number.isNaN(Date.parse(value)) && /[Zz]|[+-]\d{2}:?\d{2}$/u.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validates a registration and returns it in its canonical form.
 *
 * Throws {@link SignageProviderError} — never a `TypeError`, never anything carrying the offending
 * value — because the caller is another module's `start` hook, and what it does with a rejection is
 * its own business.
 */
export function parseProviderRegistration(value: unknown): SignageProviderRegistration {
  if (!isRecord(value)) {
    throw new SignageProviderError("SIGNAGE_PROVIDER_REGISTRATION_INVALID");
  }
  const providerId = value.providerId;
  if (!isIdentifier(providerId)) {
    throw new SignageProviderError("SIGNAGE_PROVIDER_REGISTRATION_INVALID");
  }
  if (typeof value.contractVersion !== "string") {
    throw new SignageProviderError("SIGNAGE_PROVIDER_REGISTRATION_INVALID", providerId);
  }
  if (!isSupportedProviderContractVersion(value.contractVersion)) {
    // Reported separately from a malformed registration, because an operator can act on it: the
    // provider module needs an update, and nothing about it is broken.
    throw new SignageProviderError("SIGNAGE_PROVIDER_CONTRACT_UNSUPPORTED", providerId);
  }
  if (typeof value.providerVersion !== "string" || !SEMANTIC_VERSION.test(value.providerVersion)) {
    throw new SignageProviderError("SIGNAGE_PROVIDER_REGISTRATION_INVALID", providerId);
  }
  const renderer = value.renderer;
  if (
    !isRecord(renderer) ||
    !isIdentifier(renderer.contributionId) ||
    typeof renderer.contributionVersion !== "string" ||
    !SEMANTIC_VERSION.test(renderer.contributionVersion)
  ) {
    throw new SignageProviderError("SIGNAGE_PROVIDER_REGISTRATION_INVALID", providerId);
  }
  const defaultDurationMs = value.defaultDurationMs;
  if (
    typeof defaultDurationMs !== "number" ||
    !Number.isSafeInteger(defaultDurationMs) ||
    defaultDurationMs < SIGNAGE_PROVIDER_LIMITS.minDurationMs ||
    defaultDurationMs > SIGNAGE_PROVIDER_LIMITS.maxDurationMs
  ) {
    throw new SignageProviderError("SIGNAGE_PROVIDER_REGISTRATION_INVALID", providerId);
  }
  if (
    !isFunction(value.listSources) ||
    !isFunction(value.resolveNext) ||
    !isFunction(value.refresh) ||
    (value.listItems !== undefined && !isFunction(value.listItems)) ||
    (value.readPicture !== undefined && !isFunction(value.readPicture)) ||
    (value.displayName !== undefined &&
      !isBoundedString(value.displayName, SIGNAGE_PROVIDER_LIMITS.maxLabelLength))
  ) {
    throw new SignageProviderError("SIGNAGE_PROVIDER_REGISTRATION_INVALID", providerId);
  }

  return value as unknown as SignageProviderRegistration;
}

export function parseSourceDescriptors(value: unknown): readonly SignageProviderSourceDescriptor[] {
  if (!Array.isArray(value) || value.length > SIGNAGE_PROVIDER_LIMITS.maxDiscoveryResults) {
    throw new SignageProviderError("SIGNAGE_PROVIDER_RESULT_INVALID");
  }
  return value.map((entry) => {
    if (
      !isRecord(entry) ||
      !isIdentifier(entry.id) ||
      !isBoundedString(entry.label, SIGNAGE_PROVIDER_LIMITS.maxLabelLength) ||
      (entry.description !== undefined &&
        !isBoundedString(entry.description, SIGNAGE_PROVIDER_LIMITS.maxLabelLength))
    ) {
      throw new SignageProviderError("SIGNAGE_PROVIDER_RESULT_INVALID");
    }
    return {
      id: entry.id,
      label: entry.label,
      ...(entry.description === undefined ? {} : { description: entry.description as string }),
    };
  });
}

export function parseItemDescriptors(value: unknown): readonly SignageProviderItemDescriptor[] {
  if (!Array.isArray(value) || value.length > SIGNAGE_PROVIDER_LIMITS.maxDiscoveryResults) {
    throw new SignageProviderError("SIGNAGE_PROVIDER_RESULT_INVALID");
  }
  return value.map((entry) => {
    if (
      !isRecord(entry) ||
      !isIdentifier(entry.id) ||
      !isBoundedString(entry.label, SIGNAGE_PROVIDER_LIMITS.maxLabelLength) ||
      !isInstantOrNull(entry.availableUntil) ||
      (entry.description !== undefined &&
        !isBoundedString(entry.description, SIGNAGE_PROVIDER_LIMITS.maxLabelLength))
    ) {
      throw new SignageProviderError("SIGNAGE_PROVIDER_RESULT_INVALID");
    }
    return {
      id: entry.id,
      label: entry.label,
      ...(entry.description === undefined ? {} : { description: entry.description as string }),
      ...(entry.availableUntil === undefined
        ? {}
        : { availableUntil: entry.availableUntil as string | null }),
    };
  });
}

/** The canonical form of a resolution: variants keyed and deduplicated, the default guaranteed
 * present, and every bound already applied. */
export interface ParsedProviderResolution {
  readonly itemId: string;
  readonly itemRevision: string;
  readonly label: string | null;
  readonly durationMs: number | undefined;
  readonly availableUntil: Date | null;
  readonly withdrawn: boolean;
  readonly presentation: SignageJsonValue | undefined;
  readonly pictures: readonly SignageProviderPicture[];
  /** Always contains {@link SIGNAGE_DEFAULT_AUDIENCE_KEY}. */
  readonly variants: ReadonlyMap<string, SignageJsonValue>;
}

function isPixelCount(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= SIGNAGE_PROVIDER_LIMITS.maxPicturePixels
  );
}

function parsePictures(value: unknown): readonly SignageProviderPicture[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value) || value.length > SIGNAGE_PROVIDER_LIMITS.maxPictures) {
    throw new SignageProviderError("SIGNAGE_PROVIDER_RESULT_INVALID");
  }
  const keys = new Set<string>();
  return value.map((entry: unknown) => {
    if (
      !isRecord(entry) ||
      !isIdentifier(entry.key) ||
      keys.has(entry.key) ||
      !isBoundedString(entry.revision, SIGNAGE_PROVIDER_LIMITS.maxRevisionLength) ||
      !isPixelCount(entry.width) ||
      !isPixelCount(entry.height)
    ) {
      throw new SignageProviderError("SIGNAGE_PROVIDER_RESULT_INVALID");
    }
    keys.add(entry.key);
    return {
      height: entry.height,
      key: entry.key,
      revision: entry.revision,
      width: entry.width,
    };
  });
}

/** The address a provider gave for one picture, or `null` for "none now". Whatever else came with it,
 * such as the platform's `expiresAt`, is left behind: a display spends an address at once. */
export function parsePictureAddress(value: unknown): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (
    !isRecord(value) ||
    !isBoundedString(value.url, SIGNAGE_PROVIDER_LIMITS.maxPictureUrlLength) ||
    !/^https?:\/\//u.test(value.url) ||
    !URL.canParse(value.url)
  ) {
    throw new SignageProviderError("SIGNAGE_PROVIDER_RESULT_INVALID");
  }
  return value.url;
}

/**
 * Validates one resolution.
 *
 * `null` passes straight through: "nothing available right now" is an answer, not a failure, and
 * conflating the two is how an empty Trivia pool becomes an error on a lobby wall.
 */
export function parseProviderResolution(value: unknown): ParsedProviderResolution | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (!isRecord(value)) {
    throw new SignageProviderError("SIGNAGE_PROVIDER_RESULT_INVALID");
  }
  if (
    !isIdentifier(value.itemId) ||
    !isBoundedString(value.itemRevision, SIGNAGE_PROVIDER_LIMITS.maxRevisionLength) ||
    (value.label !== undefined &&
      !isBoundedString(value.label, SIGNAGE_PROVIDER_LIMITS.maxLabelLength))
  ) {
    throw new SignageProviderError("SIGNAGE_PROVIDER_RESULT_INVALID");
  }
  if (
    value.durationMs !== undefined &&
    (typeof value.durationMs !== "number" ||
      !Number.isSafeInteger(value.durationMs) ||
      value.durationMs < SIGNAGE_PROVIDER_LIMITS.minDurationMs ||
      value.durationMs > SIGNAGE_PROVIDER_LIMITS.maxDurationMs)
  ) {
    throw new SignageProviderError("SIGNAGE_PROVIDER_RESULT_INVALID");
  }
  if (!isInstantOrNull(value.availableUntil)) {
    throw new SignageProviderError("SIGNAGE_PROVIDER_RESULT_INVALID");
  }
  if (value.withdrawn !== undefined && typeof value.withdrawn !== "boolean") {
    throw new SignageProviderError("SIGNAGE_PROVIDER_RESULT_INVALID");
  }
  if (value.presentation !== undefined && !isFiniteJson(value.presentation)) {
    throw new SignageProviderError("SIGNAGE_PROVIDER_RESULT_INVALID");
  }

  const pictures = parsePictures(value.pictures);

  const rawVariants = value.variants;
  if (
    !Array.isArray(rawVariants) ||
    rawVariants.length === 0 ||
    rawVariants.length > SIGNAGE_PROVIDER_LIMITS.maxVariants
  ) {
    throw new SignageProviderError("SIGNAGE_PROVIDER_RESULT_INVALID");
  }

  const variants = new Map<string, SignageJsonValue>();
  let payloadBytes = 0;
  for (const entry of rawVariants as readonly unknown[]) {
    if (!isRecord(entry)) {
      throw new SignageProviderError("SIGNAGE_PROVIDER_RESULT_INVALID");
    }
    const key =
      entry.audienceKey === null || entry.audienceKey === undefined
        ? SIGNAGE_DEFAULT_AUDIENCE_KEY
        : entry.audienceKey;
    if (!isBoundedString(key, 64)) {
      throw new SignageProviderError("SIGNAGE_PROVIDER_RESULT_INVALID");
    }
    if (variants.has(key)) {
      throw new SignageProviderError("SIGNAGE_PROVIDER_RESULT_INVALID");
    }
    if (!isFiniteJson(entry.payload)) {
      throw new SignageProviderError("SIGNAGE_PROVIDER_RESULT_INVALID");
    }
    payloadBytes += jsonByteLength(entry.payload);
    if (payloadBytes > SIGNAGE_PROVIDER_LIMITS.maxPayloadBytes) {
      throw new SignageProviderError("SIGNAGE_PROVIDER_RESULT_INVALID");
    }
    variants.set(key, entry.payload);
  }

  // Every channel must have something to render, and a provider with no audience-specific content
  // returns exactly one variant. Requiring the default is what makes the fallback rule real.
  if (!variants.has(SIGNAGE_DEFAULT_AUDIENCE_KEY)) {
    throw new SignageProviderError("SIGNAGE_PROVIDER_RESULT_INVALID");
  }

  const withdrawn = value.withdrawn === true;
  const availableUntil =
    typeof value.availableUntil === "string" ? new Date(value.availableUntil) : null;
  return {
    availableUntil,
    durationMs: typeof value.durationMs === "number" ? value.durationMs : undefined,
    itemId: value.itemId,
    itemRevision: value.itemRevision,
    label: value.label ?? null,
    pictures,
    presentation:
      value.presentation === undefined ? undefined : (value.presentation as SignageJsonValue),
    variants,
    withdrawn,
  };
}

export function parseProviderVariants(
  variants: readonly SignageProviderVariant[],
): ReadonlyMap<string, SignageJsonValue> {
  const parsed = parseProviderResolution({
    itemId: "x",
    itemRevision: "1",
    variants,
  });
  if (!parsed) {
    throw new SignageProviderError("SIGNAGE_PROVIDER_RESULT_INVALID");
  }
  return parsed.variants;
}
