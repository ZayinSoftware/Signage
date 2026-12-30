/**
 * The upload queue behind the image library.
 *
 * The shape of it is the whole point: **one image, one request**, several at a time but never all at
 * once. Twenty slides an operator dropped on the page become twenty individually bounded requests,
 * each of which the server can refuse cheaply, rather than one enormous one whose failure wastes
 * every byte already sent (ADR 0007). And because only a few are in flight, the dashboard stays
 * responsive and the API's memory stays bounded while a batch runs.
 *
 * Pure and injectable: the queue takes a function that uploads one file and knows nothing about HTTP,
 * so its ordering, concurrency, and failure behaviour are exercised directly.
 */

export type UploadStatus =
  | "queued"
  | "uploading"
  | "done"
  | "failed"
  | "rejected"
  /** Sent, and not refused, but nothing says that it was stored: `settle` ends it. */
  | "unknown"
  /** It had no answer, and the library has that picture, whoever added it. */
  | "found";

export interface UploadItem {
  readonly id: string;
  readonly name: string;
  readonly size: number;
  readonly status: UploadStatus;
  /** A sanitized code from the server, or one the queue itself decided before sending. */
  readonly code?: string;
  readonly message?: string;
  /** The picture of the library with the same bytes, of one that was `found`. */
  readonly imageId?: string;
}

export interface UploadFile {
  readonly name: string;
  readonly size: number;
  readonly type: string;
  slice?(start?: number, end?: number): Blob;
}

export interface UploadQueueOptions {
  readonly concurrency: number;
  readonly maxBytes: number;
  readonly maxFiles: number;
  /** Uploads exactly one file. Rejecting is a failure for that file and nothing else. */
  readonly upload: (file: UploadFile, id: string) => Promise<void>;
  /** Whether the file may be stored although `upload` rejected. It is never sent again by itself. */
  readonly mayBeStored?: (error: unknown) => boolean;
  readonly onChange: (items: readonly UploadItem[]) => void;
  readonly newId?: () => string;
}

export interface UploadQueue {
  /** Adds files and starts working. Returns immediately; progress arrives through `onChange`. */
  enqueue(files: readonly UploadFile[]): void;
  items(): readonly UploadItem[];
  /** Resolves when nothing is left in flight. */
  drain(): Promise<void>;
  clearFinished(): void;
  /** Says what became of an upload whose outcome wasn't known. Any other is left as it is. */
  settle(
    id: string,
    outcome:
      | { readonly status: "found"; readonly imageId: string }
      | { readonly status: "unknown"; readonly message: string },
  ): void;
}

/** What an upload with an unknown outcome says until the library was read again. */
export const UPLOAD_UNKNOWN = "It may be in your library. Look before you add it again.";

/** What it says while the library doesn't have it. The server may still be storing it, and it keeps a
 * picture once, however often it is added. */
export const UPLOAD_NOT_THERE_YET =
  "Not in your library yet. It may still arrive. Adding it again is safe.";

/** Formats the two rejections the queue itself makes, so an operator is told before a byte is sent
 * rather than after the server refuses. */
export const UPLOAD_REJECTIONS = Object.freeze({
  SIGNAGE_IMAGE_TOO_LARGE: "This file is larger than Signage accepts.",
  SIGNAGE_UPLOAD_BATCH_TOO_LARGE: "Too many files at once. Add them in smaller batches.",
  SIGNAGE_UPLOAD_UNSUPPORTED_TYPE: "Signage accepts PNG, JPEG, and WebP images.",
});

const ACCEPTED_TYPES: ReadonlySet<string> = new Set(["image/jpeg", "image/png", "image/webp"]);

export function createUploadQueue(options: UploadQueueOptions): UploadQueue {
  const newId = options.newId ?? (() => Math.random().toString(36).slice(2));
  let items: UploadItem[] = [];
  const pending: { item: UploadItem; file: UploadFile }[] = [];
  let active = 0;
  let idle: Promise<void> = Promise.resolve();
  let settleIdle: (() => void) | undefined;

  function publish(): void {
    options.onChange([...items]);
  }

  function replace(id: string, changes: Partial<UploadItem>): void {
    items = items.map((item) => (item.id === id ? { ...item, ...changes } : item));
    publish();
  }

  function pump(): void {
    while (active < options.concurrency && pending.length > 0) {
      const next = pending.shift();
      if (!next) {
        break;
      }
      active += 1;
      replace(next.item.id, { status: "uploading" });
      void options
        .upload(next.file, next.item.id)
        .then(() => replace(next.item.id, { status: "done" }))
        .catch((error: unknown) => {
          // One bad file fails alone. The rest of the batch keeps going, which is the entire reason
          // a batch is many requests rather than one.
          if (options.mayBeStored?.(error) === true) {
            replace(next.item.id, { message: UPLOAD_UNKNOWN, status: "unknown" });
            return;
          }
          const failure = error as { failure?: { code?: string; message?: string } };
          replace(next.item.id, {
            code: failure.failure?.code ?? "SIGNAGE_REQUEST_FAILED",
            message: failure.failure?.message ?? "Signage could not be reached.",
            status: "failed",
          });
        })
        .finally(() => {
          active -= 1;
          if (pending.length > 0) {
            pump();
          } else if (active === 0) {
            settleIdle?.();
            settleIdle = undefined;
          }
        });
    }
  }

  return {
    clearFinished(): void {
      items = items.filter((item) => item.status === "queued" || item.status === "uploading");
      publish();
    },

    drain(): Promise<void> {
      if (active === 0 && pending.length === 0) {
        return Promise.resolve();
      }
      idle = new Promise<void>((resolve) => {
        settleIdle = resolve;
      });
      return idle;
    },

    enqueue(files: readonly UploadFile[]): void {
      const accepted = files.slice(0, options.maxFiles);
      const overflow = files.slice(options.maxFiles);

      for (const file of accepted) {
        const item: UploadItem = {
          id: newId(),
          name: file.name,
          size: file.size,
          status: "queued",
        };
        items = [...items, item];
        // Two rejections happen here, before anything is sent: a file too large for Signage, and a
        // type it does not accept. The server checks both again — it must, because a browser is not
        // a security boundary — but telling an operator now costs them nothing.
        if (file.size > options.maxBytes) {
          items = items.map((candidate) =>
            candidate.id === item.id
              ? {
                  ...candidate,
                  code: "SIGNAGE_IMAGE_TOO_LARGE",
                  message: UPLOAD_REJECTIONS.SIGNAGE_IMAGE_TOO_LARGE,
                  status: "rejected",
                }
              : candidate,
          );
          continue;
        }
        if (file.type !== "" && !ACCEPTED_TYPES.has(file.type)) {
          items = items.map((candidate) =>
            candidate.id === item.id
              ? {
                  ...candidate,
                  code: "SIGNAGE_UPLOAD_UNSUPPORTED_TYPE",
                  message: UPLOAD_REJECTIONS.SIGNAGE_UPLOAD_UNSUPPORTED_TYPE,
                  status: "rejected",
                }
              : candidate,
          );
          continue;
        }
        pending.push({ file, item });
      }

      for (const file of overflow) {
        items = [
          ...items,
          {
            code: "SIGNAGE_UPLOAD_BATCH_TOO_LARGE",
            id: newId(),
            message: UPLOAD_REJECTIONS.SIGNAGE_UPLOAD_BATCH_TOO_LARGE,
            name: file.name,
            size: file.size,
            status: "rejected",
          },
        ];
      }

      publish();
      pump();
    },

    items: () => [...items],

    settle(id, outcome): void {
      const item = items.find((candidate) => candidate.id === id);
      if (
        item?.status === "unknown" &&
        (outcome.status !== "unknown" || item.message !== outcome.message)
      ) {
        items = items.map((candidate) =>
          candidate.id === id ? { id, name: item.name, size: item.size, ...outcome } : candidate,
        );
        publish();
      }
    },
  };
}
