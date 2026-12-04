import { SignageError } from "../errors.js";

/**
 * Reads a streamed request body under a hard byte bound.
 *
 * The upload route runs in the platform's `streamed` body mode, which means the platform counts
 * bytes **as they are consumed** and never materializes the body itself. Signage counts them too,
 * and stops at its own smaller limit — so an oversized upload is refused by Signage's own code with
 * Signage's own message, rather than only by the platform's later `413`.
 *
 * The bytes are accumulated because an image cannot be validated, hashed, or resized from a partial
 * stream: a decoder needs the whole file, and the decoded-pixel budget can only be checked once the
 * header is present. The bound is what makes that safe — the peak is one image, never a request of
 * unknown size, and never more than {@link maxBytes}.
 *
 * The source is cancelled as soon as the bound is passed, so a client sending more stops being read
 * rather than being read and discarded.
 */
export async function readBoundedBody(request: Request, maxBytes: number): Promise<Uint8Array> {
  const declared = request.headers.get("content-length");
  if (declared !== null) {
    const length = Number(declared);
    // A declared length over the limit is refused before a byte is read. A missing or lying one
    // bounds nothing, which is exactly why the running total below is the real check.
    if (Number.isFinite(length) && length > maxBytes) {
      throw new SignageError("SIGNAGE_IMAGE_TOO_LARGE", { maxBytes });
    }
  }

  const body = request.body;
  if (!body) {
    throw new SignageError("SIGNAGE_INVALID_REQUEST", { field: "body" });
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value) {
        continue;
      }
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new SignageError("SIGNAGE_IMAGE_TOO_LARGE", { maxBytes });
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof SignageError) {
      throw error;
    }
    // The platform errors the stream when *its* limit is passed, and cancels the source. Nothing
    // about that error reaches a caller: it becomes Signage's own bounded code.
    throw new SignageError("SIGNAGE_IMAGE_TOO_LARGE", { maxBytes });
  } finally {
    reader.releaseLock();
  }

  if (total === 0) {
    throw new SignageError("SIGNAGE_INVALID_REQUEST", { field: "body" });
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}
