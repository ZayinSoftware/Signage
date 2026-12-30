import {
  Badge,
  Button,
  ConfirmationDialog,
  Dialog,
  EmptyState,
  Field,
  Panel,
  TextInput,
} from "@ekklesia/ui";
import {
  type ChangeEvent,
  type ReactElement,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  createUploadQueue,
  UPLOAD_NOT_THERE_YET,
  type UploadFile,
  type UploadItem,
  type UploadQueue,
} from "../../browser/uploads.js";
import { failureOf, mayHaveBeenDone, type SignageApi } from "../api.js";
import { useAction, useResource } from "../hooks.js";
import { useAnnounce } from "../status.js";
import type { FolderRecord, ImageRecord, SettingsResponse } from "../types.js";
import {
  ConfirmButton,
  describeUnsaved,
  FailureNote,
  formatDate,
  RowsPlaceholder,
  renderLoadable,
  SelectField,
} from "./shared.js";

type ImageSort = "newest" | "oldest" | "name" | "name-desc";

/** Which pictures to show by folder: all of them, only those in no folder, or one folder's. */
export type FolderChoice = "all" | "none" | (string & {});

const SORT_OPTIONS: readonly { readonly label: string; readonly value: ImageSort }[] = [
  { label: "Newest first", value: "newest" },
  { label: "Oldest first", value: "oldest" },
  { label: "Name A to Z", value: "name" },
  { label: "Name Z to A", value: "name-desc" },
];

/** The library as the operator asked to see it: in a folder or not, filtered by name, then ordered.
 * Pure, so the order of a given library and choice is the same on every device and every visit. */
export function arrangeImages(
  images: readonly ImageRecord[],
  filter: string,
  sort: ImageSort,
  folder: FolderChoice = "all",
): readonly ImageRecord[] {
  const needle = filter.trim().toLowerCase();
  const inFolder =
    folder === "all"
      ? images
      : images.filter((image) =>
          folder === "none" ? image.folderId === null : image.folderId === folder,
        );
  const shown =
    needle === ""
      ? [...inFolder]
      : inFolder.filter((image) => image.displayName.toLowerCase().includes(needle));
  const byName = (left: ImageRecord, right: ImageRecord): number =>
    left.displayName.localeCompare(right.displayName, undefined, {
      numeric: true,
      sensitivity: "base",
    });
  const byDate = (left: ImageRecord, right: ImageRecord): number =>
    left.createdAt < right.createdAt ? -1 : left.createdAt > right.createdAt ? 1 : 0;
  switch (sort) {
    case "name":
      return shown.sort(byName);
    case "name-desc":
      return shown.sort((left, right) => byName(right, left));
    case "oldest":
      return shown.sort(byDate);
    default:
      return shown.sort((left, right) => byDate(right, left));
  }
}

/**
 * The native image library and its upload queue.
 *
 * The upload behaviour is the part worth reading: an operator drops twenty slides and gets twenty
 * individually bounded requests, a few at a time. The page stays responsive because only a few are
 * in flight; one bad file fails alone; and the operator learns about a file that is too large or of
 * the wrong type before a byte is sent, while the server still checks both again.
 */
export function ImagesPanel({
  api,
  settings,
  canManage,
}: {
  readonly api: SignageApi;
  readonly settings: SettingsResponse;
  readonly canManage: boolean;
}): ReactElement {
  const images = useResource(
    () => api.get<{ images: readonly ImageRecord[] }>("images"),
    [],
    "images",
  );
  const folders = useResource(
    () => api.get<{ folders: readonly FolderRecord[] }>("image-folders"),
    [],
    "image-folders",
  );
  const announce = useAnnounce();
  const [uploads, setUploads] = useState<readonly UploadItem[]>([]);
  const [folder, setFolder] = useState<FolderChoice>("all");
  const [folderDialog, setFolderDialog] = useState<"new" | "rename" | "delete" | undefined>(
    undefined,
  );
  // The upload queue is built once, so what it files new pictures under is read through a ref.
  const folderRef = useRef<FolderChoice>("all");
  folderRef.current = folder;
  const readAgain = (): void => {
    images.reload();
    folders.reload();
  };
  const move = useAction(readAgain);
  const queueRef = useRef<UploadQueue | undefined>(undefined);
  const [renaming, setRenaming] = useState<{ id: string; value: string } | undefined>(undefined);
  const [filter, setFilter] = useState("");
  const [sort, setSort] = useState<ImageSort>("newest");
  const rename = useAction(() => {
    setRenaming(undefined);
    images.reload();
    announce("Image renamed");
  }, images.reload);
  const remove = useAction(() => {
    images.reload();
    folders.reload();
    announce("Image deleted");
  }, readAgain);

  /** What was sent, for what of it gets no answer. */
  const sentRef = useRef(new Map<string, UploadFile>());

  const queue = useMemo(() => {
    const created = createUploadQueue({
      concurrency: settings.uploads.concurrency,
      maxBytes: settings.uploads.maxBytes,
      maxFiles: settings.uploads.batchMaxFiles,
      mayBeStored: (error) => mayHaveBeenDone(failureOf(error)),
      onChange: (items) => {
        setUploads(items);
        for (const id of sentRef.current.keys()) {
          const status = items.find((item) => item.id === id)?.status;
          if (status !== "uploading" && status !== "unknown") {
            sentRef.current.delete(id);
          }
        }
      },
      upload: async (file, id) => {
        const target = folderRef.current;
        sentRef.current.set(id, file);
        // One image per request, with the label in the query string so the body is exactly the
        // bytes. The server streams and counts them; nothing here buffers a second copy.
        const query = new URLSearchParams({ displayName: file.name, filename: file.name });
        const result = await api.upload<{ deduplicated?: boolean; image?: { id: string } }>(
          `images?${query.toString()}`,
          file as unknown as Blob,
          file.type,
        );
        // Added while looking inside a folder, a new picture goes into that folder, so it is where
        // the operator is looking. A picture that was already in the library stays where it was.
        if (result?.deduplicated !== true && result?.image) {
          await fileImage(api, result.image.id, target);
        }
      },
    });
    queueRef.current = created;
    return created;
  }, [
    api,
    settings.uploads.batchMaxFiles,
    settings.uploads.concurrency,
    settings.uploads.maxBytes,
  ]);

  const onFiles = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      const files = Array.from(event.target.files ?? []) as unknown as UploadFile[];
      if (files.length === 0) {
        return;
      }
      const earlier = new Set(queue.items().map((item) => item.id));
      queue.enqueue(files);
      void queue.drain().then(() => {
        images.reload();
        folders.reload();
        // Only this batch: an earlier one's finished rows may still be listed.
        const outcomes = queue.items().filter((item) => !earlier.has(item.id));
        const added = outcomes.filter((item) => item.status === "done").length;
        const failed = outcomes.filter(
          (item) => item.status === "failed" || item.status === "rejected",
        ).length;
        // The upload list on the page says which each one was and why; this is the spoken summary.
        if (added > 0) {
          announce(`${added} ${added === 1 ? "image" : "images"} added`);
        }
        if (failed > 0) {
          announce(`${failed} ${failed === 1 ? "image was" : "images were"} not added`);
        }
        const unknown = outcomes.filter((item) => item.status === "unknown").length;
        if (unknown > 0) {
          announce(`${unknown} ${unknown === 1 ? "image" : "images"} may be added`);
        }
      });
      event.target.value = "";
    },
    [announce, folders, images, queue],
  );

  // An upload whose answer was lost may be stored: the library says so, by the picture's own bytes. That
  // shows that the picture is there, never who added it: someone else may have, a moment before. So it is
  // left where it is, and the list says where that is. The upload is never sent again.
  const library = images.state;
  useEffect(() => {
    if (library.status !== "ready" || library.outdated === true) {
      return;
    }
    for (const item of queue.items()) {
      const file = sentRef.current.get(item.id);
      if (item.status !== "unknown" || file === undefined) {
        continue;
      }
      void fingerprint(file).then((sha256) => {
        // Without it, or once it is settled or cleared, there is nothing to say.
        if (sha256 === undefined || !sentRef.current.has(item.id)) {
          return;
        }
        const stored = library.value.images.find((image) => image.contentSha256 === sha256);
        if (stored === undefined) {
          queue.settle(item.id, { message: UPLOAD_NOT_THERE_YET, status: "unknown" });
          return;
        }
        queue.settle(item.id, { imageId: stored.id, status: "found" });
        announce("1 image is in your library");
      });
    }
  }, [announce, library, queue]);

  /** Where a picture that was found is now, by what the page last read. */
  const whereItIs = (imageId: string | undefined): string | undefined => {
    const image =
      library.status === "ready"
        ? library.value.images.find((candidate) => candidate.id === imageId)
        : undefined;
    const all = folders.state.status === "ready" ? folders.state.value.folders : [];
    if (image === undefined || all.length === 0) {
      return undefined;
    }
    const name = all.find((candidate) => candidate.id === image.folderId)?.name;
    return name !== undefined
      ? `In “${name}”`
      : image.folderId === null
        ? "Not in a folder"
        : undefined;
  };

  const finished = uploads.filter(
    (item) => item.status !== "queued" && item.status !== "uploading",
  );

  return (
    <Panel
      actions={
        canManage ? (
          <div className="signage-panel-actions">
            <Button
              data-testid="signage-new-folder"
              onClick={() => setFolderDialog("new")}
              variant="secondary"
            >
              + New folder
            </Button>
            <label className="signage-upload-trigger">
              <span className="ek-button ek-button--primary">Add images</span>
              <input
                accept="image/png,image/jpeg,image/webp"
                className="signage-upload-input"
                data-testid="signage-upload-input"
                multiple
                onChange={onFiles}
                type="file"
              />
            </label>
          </div>
        ) : undefined
      }
      description={`PNG, JPEG, and WebP. Up to ${Math.round(settings.uploads.maxBytes / (1024 * 1024))} MiB each, ${settings.uploads.batchMaxFiles} at a time.`}
      title="Image library"
    >
      {uploads.length === 0 ? undefined : (
        <div className="signage-uploads" data-testid="signage-uploads">
          <ul aria-label="Uploads" className="ek-list">
            {uploads.map((item) => {
              const message = item.status === "found" ? whereItIs(item.imageId) : item.message;
              return (
                <li className="ek-list__item signage-row" key={item.id}>
                  <span className="signage-row__name">{item.name}</span>
                  <Badge
                    tone={
                      item.status === "done" || item.status === "found"
                        ? "success"
                        : item.status === "failed" || item.status === "rejected"
                          ? "danger"
                          : item.status === "unknown"
                            ? "warning"
                            : "info"
                    }
                  >
                    {UPLOAD_STATUS_LABELS[item.status]}
                  </Badge>
                  {message === undefined ? undefined : (
                    <span className="signage-uploads__message">{message}</span>
                  )}
                </li>
              );
            })}
          </ul>
          {finished.length === 0 ? undefined : (
            <Button onClick={() => queue.clearFinished()} variant="quiet">
              Clear finished
            </Button>
          )}
        </div>
      )}

      {renderLoadable(
        images.state,
        (value) => {
          if (value.images.length === 0) {
            return (
              <EmptyState
                description={
                  canManage
                    ? "Choose Add images to upload a PNG, JPEG, or WebP."
                    : "Nobody has added an image yet."
                }
                title="No images yet"
              />
            );
          }
          const folderList = folders.state.status === "ready" ? folders.state.value.folders : [];
          // A folder that was deleted elsewhere is simply no longer a place to look.
          const effectiveFolder: FolderChoice =
            folder === "all" || folder === "none" || folderList.some((entry) => entry.id === folder)
              ? folder
              : "all";
          const shown = arrangeImages(value.images, filter, sort, effectiveFolder);
          const unfiled = value.images.filter((image) => image.folderId === null).length;
          const currentFolder = folderList.find((entry) => entry.id === effectiveFolder);
          const viewName =
            effectiveFolder === "all"
              ? "All images"
              : effectiveFolder === "none"
                ? "Not in a folder"
                : (currentFolder?.name ?? "Folder");
          const chip = (value: FolderChoice, label: string, count: number): ReactElement => (
            <Button
              aria-pressed={effectiveFolder === value}
              className="signage-folder-chip"
              key={value}
              onClick={() => setFolder(value)}
              size="sm"
              variant={effectiveFolder === value ? "primary" : "secondary"}
            >
              <span className="signage-folder-chip__name">{label}</span>
              <span className="signage-folder-chip__count">{count}</span>
            </Button>
          );
          return (
            <>
              <div className="signage-library-tools">
                <Field label="Find an image">
                  {(control) => (
                    <TextInput
                      {...control}
                      onChange={(event) => setFilter(event.target.value)}
                      placeholder="Type part of a name"
                      type="search"
                      value={filter}
                    />
                  )}
                </Field>
                <SelectField
                  className="signage-library-sort"
                  label="Order"
                  onChange={setSort}
                  options={SORT_OPTIONS}
                  value={sort}
                />
              </div>
              {folderList.length === 0 ? (
                canManage ? (
                  <p className="signage-muted signage-folder-tip">
                    Keep a long library tidy: choose <strong>+ New folder</strong> and file pictures
                    in it.
                  </p>
                ) : undefined
              ) : (
                <fieldset aria-label="Folders" className="signage-folder-bar">
                  {chip("all", "All images", value.images.length)}
                  {chip("none", "Not in a folder", unfiled)}
                  {folderList.map((entry) => chip(entry.id, entry.name, entry.imageCount))}
                </fieldset>
              )}
              <div className="signage-library-view">
                <h3 className="signage-library-view__title">{viewName}</h3>
                <p aria-live="polite" className="signage-muted signage-library-count">
                  {shown.length === value.images.length
                    ? `${shown.length} ${shown.length === 1 ? "image" : "images"}`
                    : `${shown.length} of ${value.images.length} images shown`}
                </p>
                {canManage && currentFolder !== undefined ? (
                  <div className="signage-library-view__actions">
                    <Button
                      aria-label={`Rename the folder ${currentFolder.name}`}
                      onClick={() => setFolderDialog("rename")}
                      size="sm"
                      variant="quiet"
                    >
                      Rename folder
                    </Button>
                    <Button
                      aria-label={`Delete the folder ${currentFolder.name}`}
                      onClick={() => setFolderDialog("delete")}
                      size="sm"
                      variant="quiet"
                    >
                      Delete folder
                    </Button>
                  </div>
                ) : undefined}
              </div>
              {shown.length === 0 ? (
                <EmptyState
                  action={
                    <Button
                      onClick={() => {
                        setFilter("");
                        setFolder("all");
                      }}
                      variant="secondary"
                    >
                      Show all images
                    </Button>
                  }
                  description={
                    filter.trim() !== ""
                      ? `No image in ${viewName === "All images" ? "your library" : `“${viewName}”`} has "${filter.trim()}" in its name.`
                      : effectiveFolder === "none"
                        ? "Every picture is in a folder."
                        : "File pictures here with the Folder choice on a picture, or add new ones while this folder is open."
                  }
                  title={
                    filter.trim() !== ""
                      ? "Nothing matches"
                      : effectiveFolder === "none"
                        ? "Nothing is left outside a folder"
                        : "This folder is empty"
                  }
                />
              ) : (
                <ul
                  aria-label="Images"
                  className="signage-image-grid"
                  data-testid="signage-image-grid"
                >
                  {shown.map((image) => (
                    <ImageCard
                      canManage={canManage}
                      folders={folderList}
                      image={image}
                      key={image.id}
                      onDelete={() => remove.run(() => api.send("DELETE", `images/${image.id}`))}
                      onMove={(folderId) =>
                        move.run(async () => {
                          await api.send("PATCH", `images/${image.id}`, { folderId });
                          announce(
                            folderId === null
                              ? "Taken out of its folder"
                              : `Moved to ${folderList.find((entry) => entry.id === folderId)?.name ?? "the folder"}`,
                          );
                        })
                      }
                      onRename={(displayName) =>
                        rename.run(() => api.send("PATCH", `images/${image.id}`, { displayName }))
                      }
                      pending={rename.pending}
                      problem={
                        renaming?.id === image.id && rename.failure !== undefined
                          ? describeUnsaved(rename.failure)
                          : undefined
                      }
                      removing={remove.pending}
                      renaming={renaming?.id === image.id ? renaming.value : undefined}
                      setRenaming={(value) =>
                        setRenaming(value === undefined ? undefined : { id: image.id, value })
                      }
                      timezone={settings.timezone}
                    />
                  ))}
                </ul>
              )}
              <FolderDialogs
                api={api}
                current={currentFolder}
                dialog={folderDialog}
                onClose={() => setFolderDialog(undefined)}
                onDeleted={() => {
                  setFolderDialog(undefined);
                  setFolder("all");
                  folders.reload();
                  images.reload();
                }}
                onNamed={(created) => {
                  setFolderDialog(undefined);
                  folders.reload();
                  if (created !== undefined) {
                    setFolder(created);
                  }
                }}
                onUnanswered={readAgain}
              />
            </>
          );
        },
        {
          label: "Loading images…",
          onRetry: images.reload,
          placeholder: <RowsPlaceholder label="Loading images…" rows={2} />,
        },
      )}
      <FailureNote failure={remove.failure ?? move.failure} />
    </Panel>
  );
}

/**
 * One image in the library. Every card has the same three parts at the same sizes — a fixed picture
 * frame, a one-line name, and a row of actions pinned to the bottom — so a long file name or a tall
 * picture never moves a button. The frame letterboxes (never crops or stretches) whatever the
 * picture's shape.
 */
function ImageCard({
  canManage,
  folders,
  image,
  onDelete,
  onMove,
  onRename,
  pending,
  problem,
  removing,
  renaming,
  setRenaming,
  timezone,
}: {
  readonly canManage: boolean;
  readonly folders: readonly FolderRecord[];
  readonly image: ImageRecord;
  readonly onDelete: () => void;
  readonly onMove: (folderId: string | null) => void;
  readonly onRename: (displayName: string) => void;
  readonly pending: boolean;
  /** Why the last save of this card's name was refused, said inside the card. */
  readonly problem: string | undefined;
  readonly removing: boolean;
  readonly renaming: string | undefined;
  readonly setRenaming: (value: string | undefined) => void;
  readonly timezone: string;
}): ReactElement {
  const thumbnail = image.renditions.find((rendition) => rendition.kind === "thumbnail");
  const blank = renaming !== undefined && renaming.trim() === "";
  // The one line under the name: what the picture is, or while renaming, how to finish and what is wrong.
  const detail =
    renaming === undefined
      ? `${image.width}×${image.height} · ${formatDate(image.createdAt, timezone)}`
      : blank
        ? "A picture needs a name."
        : (problem ?? "Enter to save, Escape to cancel");
  const save = (): void => {
    if (renaming !== undefined && renaming.trim() !== "" && !pending) {
      onRename(renaming.trim());
    }
  };
  return (
    <li className="signage-image">
      <div className="signage-image__frame">
        {thumbnail === undefined ? (
          <span className="signage-image__missing">No preview</span>
        ) : (
          <img
            alt={image.displayName}
            className="signage-image__thumbnail"
            loading="lazy"
            src={thumbnail.url}
          />
        )}
      </div>
      <div className="signage-image__meta">
        {/* The name's place is one fixed row tall whether it shows the name or the box for changing
            it, so starting to rename moves nothing; a refusal is said in the detail line below it. */}
        <div className="signage-image__title">
          {renaming === undefined ? (
            <p className="signage-image__name" title={image.displayName}>
              {image.displayName}
            </p>
          ) : (
            <TextInput
              aria-describedby={`${image.id}-rename-note`}
              aria-invalid={blank || problem !== undefined ? true : undefined}
              aria-label={`New name for ${image.displayName}`}
              autoFocus
              className="signage-image__name-input"
              maxLength={120}
              onChange={(event) => setRenaming(event.target.value)}
              onFocus={(event) => event.currentTarget.select()}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  setRenaming(undefined);
                } else if (event.key === "Enter") {
                  event.preventDefault();
                  save();
                }
              }}
              value={renaming}
            />
          )}
        </div>
        <p
          className="signage-image__detail"
          data-problem={
            renaming !== undefined && (blank || problem !== undefined) ? "true" : undefined
          }
          id={`${image.id}-rename-note`}
          role={renaming !== undefined && (blank || problem !== undefined) ? "alert" : undefined}
          title={renaming === undefined ? undefined : detail}
        >
          {detail}
        </p>
        {image.expiresAt === null ? undefined : (
          <Badge className="signage-image__expiry" tone="warning">
            {`Expires ${formatDate(image.expiresAt, timezone)}`}
          </Badge>
        )}
        {folders.length === 0 ? undefined : canManage ? (
          <SelectField
            className="signage-image__folder"
            label="Folder"
            onChange={(next) => onMove(next === "" ? null : next)}
            options={[
              { label: "Not in a folder", value: "" },
              ...folders.map((entry) => ({ label: entry.name, value: entry.id })),
            ]}
            value={image.folderId ?? ""}
          />
        ) : image.folderId === null ? undefined : (
          <p className="signage-image__detail">
            {`In ${folders.find((entry) => entry.id === image.folderId)?.name ?? "a folder"}`}
          </p>
        )}
      </div>
      {canManage ? (
        <div className="signage-image__actions">
          {renaming === undefined ? (
            <Button
              aria-label={`Rename ${image.displayName}`}
              onClick={() => setRenaming(image.displayName)}
            >
              Rename
            </Button>
          ) : (
            <>
              <Button disabled={pending || renaming.trim() === ""} onClick={save} variant="primary">
                Save
              </Button>
              <Button onClick={() => setRenaming(undefined)}>Cancel</Button>
            </>
          )}
          {renaming === undefined ? (
            <ConfirmButton
              confirmLabel="Delete this image"
              disabled={removing}
              label="Delete"
              onConfirm={onDelete}
              testId={`signage-image-delete-${image.id}`}
            />
          ) : undefined}
        </div>
      ) : undefined}
    </li>
  );
}

/**
 * Making, renaming and deleting a folder. Each is one small question; none moves anything in storage.
 * Deleting says what happens to the pictures in it before it happens: they stay, filed under nothing.
 */
function FolderDialogs({
  api,
  current,
  dialog,
  onClose,
  onDeleted,
  onNamed,
  onUnanswered,
}: {
  readonly api: SignageApi;
  readonly current: FolderRecord | undefined;
  readonly dialog: "new" | "rename" | "delete" | undefined;
  readonly onClose: () => void;
  readonly onDeleted: () => void;
  readonly onNamed: (createdId: string | undefined) => void;
  readonly onUnanswered: () => void;
}): ReactElement {
  const announce = useAnnounce();
  const [name, setName] = useState("");
  const input = useRef<HTMLInputElement | null>(null);
  const save = useAction(undefined, onUnanswered);
  const { clearFailure } = save;
  useEffect(() => {
    if (dialog === "new" || dialog === "rename") {
      setName(dialog === "rename" ? (current?.name ?? "") : "");
      clearFailure();
    }
  }, [dialog, current?.name, clearFailure]);
  const submit = (): void => {
    const trimmed = name.trim();
    if (trimmed === "" || save.pending) {
      return;
    }
    save.run(async () => {
      if (dialog === "rename" && current !== undefined) {
        await api.send("PATCH", `image-folders/${current.id}`, { name: trimmed });
        announce("Folder renamed");
        onNamed(undefined);
      } else {
        const created = await api.send<{ folder: { id: string } }>("POST", "image-folders", {
          name: trimmed,
        });
        announce(`Folder "${trimmed}" created`);
        onNamed(created.folder.id);
      }
    });
  };
  return (
    <>
      <Dialog
        actions={
          <>
            <Button onClick={onClose}>Cancel</Button>
            <Button
              disabled={save.pending || name.trim() === ""}
              onClick={submit}
              variant="primary"
            >
              {dialog === "rename" ? "Save" : "Create folder"}
            </Button>
          </>
        }
        data-testid="signage-folder-dialog"
        description="Folders only help you find pictures."
        initialFocusRef={input}
        onDismiss={onClose}
        open={dialog === "new" || dialog === "rename"}
        title={dialog === "rename" ? "Rename folder" : "New folder"}
      >
        <form
          className="signage-dialog-form"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <Field label="Folder name">
            {(control) => (
              <TextInput
                {...control}
                maxLength={80}
                onChange={(event) => setName(event.target.value)}
                placeholder="Easter"
                ref={input}
                value={name}
              />
            )}
          </Field>
          <FailureNote failure={save.failure} />
        </form>
      </Dialog>
      <ConfirmationDialog
        busy={save.pending}
        confirmLabel="Delete folder"
        data-testid="signage-folder-delete-dialog"
        description={
          current === undefined
            ? undefined
            : `${current.imageCount === 0 ? "It is empty." : `Its ${current.imageCount} ${current.imageCount === 1 ? "picture stays" : "pictures stay"} in your library, filed under “Not in a folder”.`} Timelines are not affected.`
        }
        onCancel={onClose}
        onConfirm={() => {
          if (current === undefined) {
            return;
          }
          const target = current;
          save.run(async () => {
            await api.send("DELETE", `image-folders/${target.id}`);
            announce(`Folder "${target.name}" deleted`);
            onDeleted();
          });
        }}
        open={dialog === "delete" && current !== undefined}
        title={current === undefined ? "Delete folder?" : `Delete “${current.name}”?`}
        tone="destructive"
      />
    </>
  );
}

/** Puts a new picture into the folder it was added to. */
async function fileImage(api: SignageApi, imageId: string, folder: FolderChoice): Promise<void> {
  if (folder === "all" || folder === "none") {
    return;
  }
  try {
    await api.send("PATCH", `images/${imageId}`, { folderId: folder });
  } catch {
    // It is uploaded; at worst it is not filed. That is not a failed upload.
  }
}

/** The SHA-256 of a file's bytes, as the server states it. A browser offers it on an HTTPS page. */
async function fingerprint(file: UploadFile): Promise<string | undefined> {
  try {
    const digest = await crypto.subtle.digest(
      "SHA-256",
      await (file as unknown as Blob).arrayBuffer(),
    );
    return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  } catch {
    return undefined;
  }
}

const UPLOAD_STATUS_LABELS: Readonly<Record<UploadItem["status"], string>> = Object.freeze({
  done: "Added",
  failed: "Failed",
  found: "In your library",
  queued: "Waiting",
  rejected: "Not added",
  unknown: "May be added",
  uploading: "Uploading…",
});
