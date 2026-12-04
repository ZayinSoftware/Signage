/**
 * The bounds Signage's native image ingest enforces, in one place.
 *
 * These are Signage's own product limits, deliberately inside the platform's. The platform's
 * absolute request-body ceiling is 32 MiB; Signage declares 25 MiB and refuses anything larger
 * itself rather than relying on the platform's refusal. Two limits that agree are two chances to
 * catch a mistake, and a module that only had the platform's would silently change its own product
 * behaviour if the platform's ever moved.
 *
 * The upload route carries **raw image bytes**, not a multipart envelope, so the declared allowance
 * is exactly the image limit. One request is one file; nothing in Signage can express an aggregate
 * upload, and the filename and display name travel in the query string.
 */

/** The largest image file an operator may upload. */
export const SIGNAGE_IMAGE_MAX_BYTES = 25 * 1024 * 1024;

/**
 * The decoded-pixel budget.
 *
 * File size does not bound decoding: a few hundred kilobytes of PNG can decode to gigabytes of
 * pixels, which is the actual shape of a decompression bomb. 40 million pixels is roughly a 7700 ×
 * 5200 photograph — far beyond any signage slide, and far below anything that threatens the process.
 */
export const SIGNAGE_IMAGE_MAX_PIXELS = 40_000_000;

/** How many files the dashboard offers to queue at once. One request each, always. */
export const SIGNAGE_UPLOAD_BATCH_MAX_FILES = 20;

/** How many of those requests the dashboard runs concurrently. Bounded so a batch cannot pin the
 * API's memory with several simultaneous full-size images, and so the dashboard stays responsive. */
export const SIGNAGE_UPLOAD_CONCURRENCY = 3;

export const SIGNAGE_IMAGE_DISPLAY_RENDITION = Object.freeze({
  kind: "display" as const,
  maxWidth: 1920,
  maxHeight: 1080,
  quality: 82,
});

export const SIGNAGE_IMAGE_THUMBNAIL_RENDITION = Object.freeze({
  kind: "thumbnail" as const,
  maxWidth: 480,
  maxHeight: 270,
  quality: 72,
});
