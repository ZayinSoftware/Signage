import type { ModuleUiApiClient } from "@ekklesia/module-ui-sdk";

/**
 * Signage's dashboard talking to Signage's own backend.
 *
 * Every path here is **relative to this module's own API root**, and the host resolves it. Nothing
 * in this file builds `/api/v1/modules/signage/...`: that prefix is Ekklesia's private deployment
 * detail, and a UI that wrote it would be welded to Ekklesia and unhostable anywhere else.
 *
 * Failures become one small, typed shape. The server already sanitizes what it says; this keeps a
 * network error and a refusal indistinguishable in the places where they should be — a screen that
 * cannot load — and distinguishable where they matter, in a form that can show *why* a save was
 * refused.
 */

export interface SignageApiFailure {
  readonly code: string;
  readonly message: string;
  readonly status: number;
  readonly detail?: Readonly<Record<string, number | string | null>> | undefined;
}

export class SignageRequestError extends Error {
  readonly failure: SignageApiFailure;

  constructor(failure: SignageApiFailure) {
    super(failure.message);
    this.name = "SignageRequestError";
    this.failure = failure;
  }
}

const GENERIC: SignageApiFailure = {
  code: "SIGNAGE_REQUEST_FAILED",
  message: "Signage could not be reached.",
  status: 0,
};

/** What any error of a request, or around one, comes down to. */
export function failureOf(error: unknown): SignageApiFailure {
  return error instanceof SignageRequestError ? error.failure : GENERIC;
}

/**
 * Only a refusal (4xx) says that nothing was changed. Without an answer, the change may have been made
 * and its answer lost. The server's own errors (5xx) say no more: some routes read what they changed,
 * or ask storage for its addresses, after the change is kept.
 */
export function mayHaveBeenDone(failure: SignageApiFailure): boolean {
  return !(failure.status >= 400 && failure.status < 500);
}

async function readFailure(response: Response): Promise<SignageApiFailure> {
  try {
    const body = (await response.json()) as {
      code?: unknown;
      message?: unknown;
      detail?: unknown;
    };
    if (typeof body.code === "string" && typeof body.message === "string") {
      return {
        code: body.code,
        ...(typeof body.detail === "object" && body.detail !== null
          ? { detail: body.detail as SignageApiFailure["detail"] }
          : {}),
        message: body.message,
        status: response.status,
      };
    }
  } catch {
    // A response that is not Signage's own error shape tells the operator nothing useful, and
    // guessing at it would put someone else's words on the screen.
  }
  return { ...GENERIC, status: response.status };
}

export interface SignageApi {
  get<Result>(path: string): Promise<Result>;
  send<Result>(
    method: "POST" | "PATCH" | "PUT" | "DELETE",
    path: string,
    body?: unknown,
  ): Promise<Result>;
  /** One image, one request. The queue that drives this lives in `browser/uploads.ts`. */
  upload<Result>(path: string, bytes: Blob, contentType: string): Promise<Result>;
}

export function createSignageApi(client: ModuleUiApiClient): SignageApi {
  async function request<Result>(path: string, init: RequestInit | undefined): Promise<Result> {
    let response: Response;
    try {
      response = await client.request(path, init);
    } catch {
      throw new SignageRequestError(GENERIC);
    }
    if (!response.ok) {
      throw new SignageRequestError(await readFailure(response));
    }
    if (response.status === 204) {
      return undefined as Result;
    }
    try {
      return (await response.json()) as Result;
    } catch {
      throw new SignageRequestError({ ...GENERIC, status: response.status });
    }
  }

  return {
    get: (path) => request(path, undefined),
    send: (method, path, body) =>
      request(path, {
        ...(body === undefined
          ? {}
          : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
        method,
      }),
    upload: (path, bytes, contentType) =>
      request(path, { body: bytes, headers: { "content-type": contentType }, method: "POST" }),
  };
}
