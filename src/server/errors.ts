/**
 * Signage's one sanitized failure vocabulary.
 *
 * Every error that can reach a browser, a log, or an operator carries a **stable code and a fixed
 * message**, and deliberately nothing else: no caught exception, no stack, no cause, no SQL, no
 * object key, no storage endpoint, no provider text, no machine path, and no payload. This follows
 * the same discipline as the platform's own `ModuleStorageError` and migration-runner errors.
 *
 * A `detail` is allowed only when it is a value **Signage itself supplied or the caller itself
 * sent** — an asset id the caller named, a limit Signage declared. It is never something the host,
 * the database, or another module handed back.
 */
export const SIGNAGE_ERROR_CODES = [
  /** The request body, query, or path parameter is not something this route accepts. */
  "SIGNAGE_INVALID_REQUEST",
  /** The named resource does not exist, or is not one this caller may address. */
  "SIGNAGE_NOT_FOUND",
  /** The request is well formed but conflicts with current state. */
  "SIGNAGE_CONFLICT",
  /** The asset is referenced by a timeline slot, a pinned item, or a live static hold. */
  "SIGNAGE_ASSET_IN_USE",
  /** The uploaded bytes are not a still PNG, JPEG, or WebP. */
  "SIGNAGE_IMAGE_UNSUPPORTED_FORMAT",
  /** The uploaded bytes could not be decoded as an image at all. */
  "SIGNAGE_IMAGE_MALFORMED",
  /** Animation is not supported; a signage slide is a still frame. */
  "SIGNAGE_IMAGE_ANIMATED",
  /** Multipage input is not supported. */
  "SIGNAGE_IMAGE_MULTIPAGE",
  /** The upload exceeded Signage's per-file byte limit. */
  "SIGNAGE_IMAGE_TOO_LARGE",
  /** The image decodes to more pixels than Signage will process. */
  "SIGNAGE_IMAGE_PIXEL_LIMIT",
  /** Object storage could not be reached, or refused the operation. */
  "SIGNAGE_STORAGE_UNAVAILABLE",
  /** Signage could not complete the operation, and has said everything it safely can. */
  "SIGNAGE_OPERATION_FAILED",
] as const;

export type SignageErrorCode = (typeof SIGNAGE_ERROR_CODES)[number];

const messages: Readonly<Record<SignageErrorCode, string>> = Object.freeze({
  SIGNAGE_ASSET_IN_USE: "This image is still referenced and cannot be deleted.",
  SIGNAGE_CONFLICT: "The request conflicts with the current state.",
  SIGNAGE_IMAGE_ANIMATED: "Animated images are not supported.",
  SIGNAGE_IMAGE_MALFORMED: "The uploaded file is not a decodable image.",
  SIGNAGE_IMAGE_MULTIPAGE: "Multipage images are not supported.",
  SIGNAGE_IMAGE_PIXEL_LIMIT: "The image exceeds the decoded-pixel limit.",
  SIGNAGE_IMAGE_TOO_LARGE: "The image exceeds the maximum upload size.",
  SIGNAGE_IMAGE_UNSUPPORTED_FORMAT: "Only still PNG, JPEG, and WebP images are supported.",
  SIGNAGE_INVALID_REQUEST: "The request is not valid.",
  SIGNAGE_NOT_FOUND: "The requested resource was not found.",
  SIGNAGE_OPERATION_FAILED: "The operation could not be completed.",
  SIGNAGE_STORAGE_UNAVAILABLE: "Object storage is not available.",
});

const statuses: Readonly<Record<SignageErrorCode, number>> = Object.freeze({
  SIGNAGE_ASSET_IN_USE: 409,
  SIGNAGE_CONFLICT: 409,
  SIGNAGE_IMAGE_ANIMATED: 415,
  SIGNAGE_IMAGE_MALFORMED: 422,
  SIGNAGE_IMAGE_MULTIPAGE: 415,
  SIGNAGE_IMAGE_PIXEL_LIMIT: 413,
  SIGNAGE_IMAGE_TOO_LARGE: 413,
  SIGNAGE_IMAGE_UNSUPPORTED_FORMAT: 415,
  SIGNAGE_INVALID_REQUEST: 400,
  SIGNAGE_NOT_FOUND: 404,
  SIGNAGE_OPERATION_FAILED: 500,
  SIGNAGE_STORAGE_UNAVAILABLE: 503,
});

/** What a caller may safely be told alongside a code: values the caller sent, or limits Signage
 * declared. Never a host value, a driver message, or another module's text. */
export type SignageErrorDetail = Readonly<Record<string, number | string | null>>;

export class SignageError extends Error {
  readonly code: SignageErrorCode;
  readonly status: number;
  readonly detail?: SignageErrorDetail;

  constructor(code: SignageErrorCode, detail?: SignageErrorDetail) {
    super(messages[code]);
    this.name = "SignageError";
    this.code = code;
    this.status = statuses[code];
    if (detail !== undefined) {
      this.detail = Object.freeze({ ...detail });
    }
    this.stack = `${this.name}: ${this.message}`;
  }
}

export function signageErrorResponse(error: SignageError): Response {
  return Response.json(
    { code: error.code, message: error.message, ...(error.detail ? { detail: error.detail } : {}) },
    { status: error.status },
  );
}

/**
 * The one boundary every Signage route handler runs inside.
 *
 * A `SignageError` becomes its own sanitized response. **Anything else becomes
 * `SIGNAGE_OPERATION_FAILED` with nothing of the caught value in it** — a database error, a storage
 * failure, a bug, and a provider's own exception all look identical from outside, which is the
 * point. The platform would sanitize an uncaught throw too; catching it here is how Signage keeps a
 * useful code instead of a generic one.
 */
export async function signageBoundary(run: () => Promise<Response>): Promise<Response> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof SignageError) {
      return signageErrorResponse(error);
    }
    return signageErrorResponse(new SignageError("SIGNAGE_OPERATION_FAILED"));
  }
}
