import { SIGNAGE_NATIVE_PROVIDER_ID, SIGNAGE_NATIVE_RENDERER } from "../../shared/native-images.js";
import type { SignageStore, StoredImage } from "../store/types.js";
import type {
  SignageProviderDiscoveryRequest,
  SignageProviderItemDescriptor,
  SignageProviderRefreshRequest,
  SignageProviderRegistration,
  SignageProviderResolution,
  SignageProviderResolveRequest,
  SignageProviderSourceDescriptor,
} from "./contract.js";
import { SIGNAGE_PROVIDER_CONTRACT_VERSION } from "./contract.js";

/**
 * Signage's own content provider.
 *
 * It implements the identical registration shape an external provider implements, registers through
 * the identical capability, and resolves through the identical code path (ADR 0001). That is the
 * whole point: there is **one** selection pipeline, so history, `previous`, restart recovery,
 * audience variants, and offline continuation are written once rather than twice and drifting.
 *
 * Two things are special about it, and only two:
 *
 * - Its renderer is `signage.native-image`, which is not a browser contribution at all. A display
 *   that sees that identity paints an image element itself instead of asking the host to mount
 *   anything, because the content is Signage's own.
 * - Its payload shape is Signage's own, so the display-state route may read it — to mint fresh
 *   delivery URLs from the stored object keys. Every *other* provider's payload stays opaque.
 */

/** The one source Signage's own provider offers: every ready, currently-available image, in the
 * order they were added, cycling forever. A pinned slot does not use this at all. */
export const SIGNAGE_NATIVE_LIBRARY_SOURCE = "library";

/** What a native-image selection carries. The renditions are **object keys**, not URLs: a URL is a
 * bearer capability with an expiry, minted when something is about to be delivered and never
 * stored (ADR 0007). */
// A `type` rather than an `interface` on purpose: TypeScript grants a type alias an implicit index
// signature, so this shape is assignable to `SignageJsonValue` without a cast — which is the
// compiler proving that everything Signage's own provider emits really is finite JSON.
export type SignageNativeImagePayload = {
  readonly kind: "native-image";
  readonly imageId: string;
  readonly displayName: string;
  readonly width: number;
  readonly height: number;
  readonly renditionKeys: { readonly display: string; readonly thumbnail: string };
};

function isAvailable(image: StoredImage, at: Date): boolean {
  if (image.status !== "ready") {
    return false;
  }
  // Half-open: available up to but not including the expiration instant.
  return image.expiresAt === null || at < image.expiresAt;
}

function payloadFor(image: StoredImage): SignageNativeImagePayload {
  const display = image.renditions.find((rendition) => rendition.kind === "display");
  const thumbnail = image.renditions.find((rendition) => rendition.kind === "thumbnail");
  return {
    displayName: image.displayName,
    height: image.height,
    imageId: image.id,
    kind: "native-image",
    renditionKeys: {
      display: display?.objectKey ?? image.originalObjectKey,
      thumbnail: thumbnail?.objectKey ?? image.originalObjectKey,
    },
    width: image.width,
  };
}

function resolutionFor(image: StoredImage): SignageProviderResolution {
  return {
    availableUntil: image.expiresAt?.toISOString() ?? null,
    // The image's own content hash is its revision: different bytes are a different asset, so a
    // rendition can never change underneath a revision that stayed the same.
    itemId: image.id,
    itemRevision: image.contentSha256.slice(0, 32),
    // One variant, under the default key. Native images have no audience-specific rendering: a
    // church's slide is the same slide in the room and online.
    variants: [{ audienceKey: null, payload: payloadFor(image) }],
  };
}

export interface NativeImageProviderOptions {
  readonly store: SignageStore;
  readonly defaultDurationMs: number;
  readonly now?: () => Date;
}

/**
 * Builds the registration for Signage's built-in image provider.
 *
 * The library source's rotation cursor is held **in memory, per selection scope**. That is a
 * deliberate simplification with a stated cost: a restart resumes the library rotation from the
 * image that last played in that scope when Signage can tell it — which it can, because it persists
 * every resolved selection — and from the beginning when it cannot. The current slide itself is
 * unaffected either way, because that is persisted authoritative state rather than a cursor.
 */
export interface NativeImageProvider {
  readonly registration: SignageProviderRegistration;
  /** Re-seeds a scope's rotation from what actually played last, so a restart continues the library
   * where it left off rather than at the beginning. */
  seedCursor(selectionScopeId: string, itemId: string): void;
}

export function createNativeImageProvider(
  options: NativeImageProviderOptions,
): NativeImageProvider {
  const now = options.now ?? (() => new Date());
  const cursors = new Map<string, string>();

  async function available(at: Date): Promise<readonly StoredImage[]> {
    const images = await options.store.listImages();
    return (
      images
        .filter((image) => isAvailable(image, at))
        // Oldest first, so a rotation an operator watched yesterday runs in the same order today.
        .slice()
        .sort((left, right) => left.createdAt.getTime() - right.createdAt.getTime())
    );
  }

  const registration: SignageProviderRegistration = {
    contractVersion: SIGNAGE_PROVIDER_CONTRACT_VERSION,
    defaultDurationMs: options.defaultDurationMs,

    async listItems(
      _request: SignageProviderDiscoveryRequest,
    ): Promise<readonly SignageProviderItemDescriptor[]> {
      const at = now();
      const images = await available(at);
      return images.map((image) => ({
        availableUntil: image.expiresAt?.toISOString() ?? null,
        description: `${image.width}×${image.height}`,
        id: image.id,
        label: image.displayName,
      }));
    },

    listSources(
      _request: SignageProviderDiscoveryRequest,
    ): readonly SignageProviderSourceDescriptor[] {
      return [
        {
          description:
            "Every Signage image that is ready and not expired, in the order it was added.",
          id: SIGNAGE_NATIVE_LIBRARY_SOURCE,
          label: "All Signage images",
        },
      ];
    },

    providerId: SIGNAGE_NATIVE_PROVIDER_ID,
    providerVersion: "1.0.0",

    async refresh(
      request: SignageProviderRefreshRequest,
    ): Promise<SignageProviderResolution | null> {
      const image = await options.store.findImage(request.itemId);
      if (!image) {
        // The operator deleted it. That is a withdrawal, not a failure: the item is genuinely gone,
        // and the slot should stop showing it at the next safe boundary rather than keeping a stale
        // frame forever.
        return {
          itemId: request.itemId,
          itemRevision: "deleted",
          variants: [{ audienceKey: null, payload: { kind: "withdrawn" } }],
          withdrawn: true,
        };
      }
      if (!isAvailable(image, new Date(request.at))) {
        // Expired or not yet ready: nothing to show right now, which is a skip rather than an error.
        return null;
      }
      return resolutionFor(image);
    },

    renderer: { contributionId: SIGNAGE_NATIVE_RENDERER, contributionVersion: "1.0.0" },

    async resolveNext(
      request: SignageProviderResolveRequest,
    ): Promise<SignageProviderResolution | null> {
      if (request.sourceId !== SIGNAGE_NATIVE_LIBRARY_SOURCE) {
        return null;
      }
      const images = await available(new Date(request.at));
      if (images.length === 0) {
        return null;
      }
      const previous = cursors.get(request.selectionScopeId);
      const index =
        previous === undefined ? -1 : images.findIndex((image) => image.id === previous);
      // Round robin. An image added or removed since the last turn simply shifts the ring; nothing
      // about the cursor is an index into a list that may have changed underneath it.
      const next = images[(index + 1) % images.length] as StoredImage;
      cursors.set(request.selectionScopeId, next.id);
      return resolutionFor(next);
    },
  };

  return {
    registration,
    seedCursor(selectionScopeId: string, itemId: string): void {
      cursors.set(selectionScopeId, itemId);
    },
  };
}
