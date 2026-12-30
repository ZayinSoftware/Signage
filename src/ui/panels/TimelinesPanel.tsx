import {
  Badge,
  Button,
  Checkbox,
  ConfirmationDialog,
  Dialog,
  EmptyState,
  Field,
  InlineNotice,
  Panel,
  TextInput,
} from "@ekklesia/ui";
import { type ReactElement, useEffect, useId, useRef, useState } from "react";
import { mayHaveBeenDone, type SignageApi } from "../api.js";
import { useAction, useResource } from "../hooks.js";
import { useAnnounce } from "../status.js";
import type {
  FolderRecord,
  ImageRecord,
  ProviderHealth,
  ProviderSourceDescriptor,
  SettingsResponse,
  TimelineDetail,
  TimelineSlot,
  TimelineSummary,
} from "../types.js";
import {
  ConfirmButton,
  describeEligibility,
  describeFailure,
  describeUnsaved,
  FailureNote,
  formatDuration,
  NATIVE_PROVIDER_ID,
  providerLabel,
  RowsPlaceholder,
  renderLoadable,
  SelectField,
} from "./shared.js";

/** The shortest and longest a slide may be shown for, as the server holds them. */
export const SLIDE_LENGTH_MIN_SECONDS = 1;
export const SLIDE_LENGTH_MAX_SECONDS = 3600;

/**
 * What someone typed in a slide's length box, as the milliseconds to save.
 *
 * Empty means "follow the default" and saves `null`, which is a different thing from typing the
 * default's own number: an empty slide moves with the installation's setting if it changes, a typed
 * one stays that long. Both are kept and neither is turned into the other.
 */
export function parseSlideLength(
  text: string,
):
  | { readonly ok: true; readonly milliseconds: number | null }
  | { readonly ok: false; readonly message: string } {
  const trimmed = text.trim().replace(",", ".");
  if (trimmed === "") {
    return { milliseconds: null, ok: true };
  }
  const seconds = Number(trimmed);
  if (!Number.isFinite(seconds)) {
    return {
      message: "Enter a number of seconds, or clear the box to use the default.",
      ok: false,
    };
  }
  if (seconds < SLIDE_LENGTH_MIN_SECONDS || seconds > SLIDE_LENGTH_MAX_SECONDS) {
    return {
      message: `Choose between ${SLIDE_LENGTH_MIN_SECONDS} second and ${SLIDE_LENGTH_MAX_SECONDS / 60} minutes.`,
      ok: false,
    };
  }
  return { milliseconds: Math.round(seconds * 1000), ok: true };
}

/** A length in the box's own words: 7, 12.5. */
function secondsText(milliseconds: number): string {
  return String(Math.round(milliseconds / 100) / 10);
}

/**
 * The timeline screens.
 *
 * A timeline is an ordered loop of slides. An operator arranges it here: pictures in a fixed order,
 * and — optionally — a rotation, one slot that shows something different each time its turn comes round:
 * a picture from the whole library, or the next item of another module's. Everything about *how* that is stored (provider sources, repeated
 * source slots) stays behind two plain actions: Add images and Add rotation.
 */
export function TimelinesPanel({
  api,
  settings,
  canManage,
  onActivate,
  activeTimelineId,
  activeGroupName,
}: {
  readonly api: SignageApi;
  readonly settings: SettingsResponse;
  readonly canManage: boolean;
  readonly onActivate: ((timelineId: string) => Promise<void>) | undefined;
  readonly activeTimelineId?: string | null;
  readonly activeGroupName?: string;
}): ReactElement {
  const timelines = useResource(
    () => api.get<{ timelines: readonly TimelineSummary[] }>("timelines"),
    [],
    "timelines",
  );
  const providers = useResource(
    () => api.get<{ providers: readonly ProviderHealth[] }>("providers"),
    [],
    "providers",
  );
  const announce = useAnnounce();
  const [selectedId, setSelectedId] = useState<string | undefined>(undefined);
  const [creating, setCreating] = useState(false);
  const activation = useAction();
  const editorRef = useRef<HTMLDivElement | null>(null);

  // On a narrow screen the editor opens below the list, out of sight of the button that opened it.
  // Bringing it into view is what makes "Edit" look like it worked.
  useEffect(() => {
    if (selectedId !== undefined) {
      editorRef.current?.scrollIntoView?.({ behavior: "smooth", block: "start" });
    }
  }, [selectedId]);

  return (
    <div className="signage-columns">
      <Panel
        actions={
          canManage ? (
            <Button onClick={() => setCreating(true)} variant="primary">
              New timeline
            </Button>
          ) : undefined
        }
        description="Each timeline is a loop of slides."
        title="Your timelines"
      >
        {renderLoadable(
          timelines.state,
          (value) =>
            value.timelines.length === 0 ? (
              <EmptyState
                action={
                  canManage ? (
                    <Button onClick={() => setCreating(true)} variant="primary">
                      New timeline
                    </Button>
                  ) : undefined
                }
                description={
                  canManage
                    ? "Create one, then add your images to it."
                    : "Nobody has created a timeline yet."
                }
                title="No timelines yet"
              />
            ) : (
              <ul aria-label="Saved timelines" className="signage-timeline-list">
                {value.timelines.map((timeline) => {
                  const active = timeline.id === activeTimelineId;
                  return (
                    <li
                      className="signage-timeline-row"
                      data-active={active ? "true" : undefined}
                      data-selected={timeline.id === selectedId ? "true" : undefined}
                      key={timeline.id}
                    >
                      <div className="signage-timeline-row__main">
                        <span className="signage-timeline-row__name">{timeline.name}</span>
                        <span className="signage-timeline-row__meta">
                          {active ? (
                            <Badge tone="success">
                              {activeGroupName ? `Active in ${activeGroupName}` : "Active"}
                            </Badge>
                          ) : undefined}
                          {describeEligibility(
                            timeline.eligibleFrom,
                            timeline.eligibleUntil,
                            settings.timezone,
                          )}
                        </span>
                      </div>
                      <div className="signage-timeline-row__actions">
                        <Button
                          aria-label={`${canManage ? "Edit" : "View"} ${timeline.name}`}
                          aria-pressed={timeline.id === selectedId}
                          className="signage-action-button"
                          onClick={() => setSelectedId(timeline.id)}
                        >
                          {canManage ? "Edit" : "View"}
                        </Button>
                        {onActivate === undefined ? undefined : (
                          <Button
                            aria-label={`${active ? "Active" : "Activate"} ${timeline.name}`}
                            className="signage-action-button"
                            disabled={activation.pending || active}
                            onClick={() =>
                              activation.run(async () => {
                                await onActivate(timeline.id);
                              })
                            }
                            variant="primary"
                          >
                            {active ? "Active" : "Activate"}
                          </Button>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            ),
          {
            label: "Loading timelines…",
            onRetry: timelines.reload,
            placeholder: <RowsPlaceholder label="Loading timelines…" />,
          },
        )}
        <FailureNote failure={activation.failure} />
      </Panel>

      {selectedId === undefined ? undefined : (
        <div ref={editorRef}>
          <TimelineEditor
            api={api}
            canManage={canManage}
            key={selectedId}
            onChanged={timelines.reload}
            onClose={() => setSelectedId(undefined)}
            providers={providers.state.status === "ready" ? providers.state.value.providers : []}
            settings={settings}
            timelineId={selectedId}
          />
        </div>
      )}

      <NewTimelineDialog
        api={api}
        onClose={() => setCreating(false)}
        onCreated={(timelineId, name) => {
          setCreating(false);
          timelines.reload();
          setSelectedId(timelineId);
          announce(`Timeline "${name}" created`);
        }}
        onUnanswered={timelines.reload}
        open={creating}
      />
    </div>
  );
}

/** Naming a new timeline is one question, so it is one small dialog rather than a form that sits on
 * the page forever. Creating it opens it for editing: the next thing anyone does is add slides. */
function NewTimelineDialog({
  api,
  onClose,
  onCreated,
  onUnanswered,
  open,
}: {
  readonly api: SignageApi;
  readonly onClose: () => void;
  readonly onCreated: (timelineId: string, name: string) => void;
  readonly onUnanswered: () => void;
  readonly open: boolean;
}): ReactElement | null {
  const [name, setName] = useState("");
  const input = useRef<HTMLInputElement | null>(null);
  const create = useAction(undefined, onUnanswered);
  const { clearFailure } = create;
  useEffect(() => {
    if (open) {
      setName("");
      clearFailure();
    }
  }, [open, clearFailure]);
  const submit = (): void => {
    const trimmed = name.trim();
    if (trimmed === "" || create.pending) {
      return;
    }
    create.run(async () => {
      const detail = await api.send<TimelineDetail>("POST", "timelines", { name: trimmed });
      onCreated(detail.timeline.id, trimmed);
    });
  };
  return (
    <Dialog
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            disabled={create.pending || name.trim() === ""}
            onClick={submit}
            variant="primary"
          >
            {create.pending ? "Creating…" : "Create timeline"}
          </Button>
        </>
      }
      data-testid="signage-new-timeline-dialog"
      initialFocusRef={input}
      onDismiss={onClose}
      open={open}
      title="New timeline"
    >
      <form
        className="signage-dialog-form"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <Field label="Name">
          {(control) => (
            <TextInput
              {...control}
              maxLength={120}
              onChange={(event) => setName(event.target.value)}
              placeholder="Sunday morning"
              ref={input}
              value={name}
            />
          )}
        </Field>
        <FailureNote failure={create.failure} />
      </form>
    </Dialog>
  );
}

interface RotationOffer {
  readonly providerId: string;
  readonly source: ProviderSourceDescriptor;
}

function TimelineEditor({
  api,
  canManage,
  onChanged,
  onClose,
  providers,
  settings,
  timelineId,
}: {
  readonly api: SignageApi;
  readonly canManage: boolean;
  readonly onChanged: () => void;
  readonly onClose: () => void;
  readonly providers: readonly ProviderHealth[];
  readonly settings: SettingsResponse;
  readonly timelineId: string;
}): ReactElement {
  const detail = useResource(
    () => api.get<TimelineDetail>(`timelines/${timelineId}`),
    [timelineId],
    `timelines/${timelineId}`,
  );
  const images = useResource(
    () => api.get<{ images: readonly ImageRecord[] }>("images"),
    [],
    "images",
  );
  // Folders only narrow the picker. If they cannot be read the picker simply offers every image.
  const folders = useResource(
    () => api.get<{ folders: readonly FolderRecord[] }>("image-folders"),
    [],
    "image-folders",
  );
  const announce = useAnnounce();
  const edit = useAction(() => {
    detail.reload();
    onChanged();
  });
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [adding, setAdding] = useState(false);
  const [renaming, setRenaming] = useState<string | undefined>(undefined);
  // The one result this page does not show by itself: a copy appears in the list above, out of sight of
  // the button that made it, so it is said here, in the page, rather than in a pop-up over the Dashboard.
  const [notice, setNotice] = useState<string | undefined>(undefined);
  const [choosingRotation, setChoosingRotation] = useState<readonly RotationOffer[] | undefined>(
    undefined,
  );
  const imageList = images.state.status === "ready" ? images.state.value.images : [];
  const imageById = new Map(imageList.map((image) => [image.id, image]));

  /** One action: the rotation exists in this timeline (made if it is new, reused if it is already
   * there) and has a slot. No second "Add slot". */
  async function addRotation(
    current: TimelineDetail,
    providerId: string,
    source: ProviderSourceDescriptor,
  ): Promise<void> {
    let sourceId = current.sources.find(
      (candidate) => candidate.providerId === providerId && candidate.sourceId === source.id,
    )?.id;
    if (sourceId === undefined) {
      const withSource = await api.send<TimelineDetail>("POST", `timelines/${timelineId}/sources`, {
        label: source.label,
        providerId,
        sourceId: source.id,
      });
      sourceId = withSource.sources.find(
        (candidate) => candidate.providerId === providerId && candidate.sourceId === source.id,
      )?.id;
    }
    if (sourceId === undefined) {
      throw new Error("The rotation was created but could not be found.");
    }
    await api.send("POST", `timelines/${timelineId}/slots`, { sourceId });
    announce(`Added a rotation: ${source.label}`);
  }

  /** Every rotation a provider offers, so Add rotation is one click when there is one choice. */
  async function startRotation(current: TimelineDetail): Promise<void> {
    const offers: RotationOffer[] = (
      await Promise.all(
        providers.map(async (provider) => {
          try {
            const response = await api.get<{ sources: readonly ProviderSourceDescriptor[] }>(
              `providers/${encodeURIComponent(provider.providerId)}/sources`,
            );
            return response.sources.map((source) => ({ providerId: provider.providerId, source }));
          } catch {
            return [];
          }
        }),
      )
    ).flat();
    const [only] = offers;
    if (only !== undefined && offers.length === 1) {
      await addRotation(current, only.providerId, only.source);
    } else if (offers.length > 1) {
      setChoosingRotation(offers);
    }
  }

  return (
    <Panel
      actions={
        <div className="signage-panel-actions">
          {canManage && detail.state.status === "ready" ? (
            <Button
              onClick={() =>
                setRenaming(detail.state.status === "ready" ? detail.state.value.timeline.name : "")
              }
            >
              Rename
            </Button>
          ) : undefined}
          <Button onClick={onClose}>Close</Button>
        </div>
      }
      description={
        canManage
          ? "Slides play from top to bottom, then the loop starts again."
          : "Slides play from top to bottom, then the loop starts again. You can look, but not change it."
      }
      title={
        detail.state.status === "ready" ? `Editing ${detail.state.value.timeline.name}` : "Timeline"
      }
    >
      {renderLoadable(
        detail.state,
        (value) => (
          <div className="signage-editor" data-testid="signage-timeline-editor">
            {renaming === undefined ? undefined : (
              <form
                className="signage-inline-form signage-rename"
                onSubmit={(event) => {
                  event.preventDefault();
                  const next = renaming.trim();
                  if (next === "" || edit.pending) {
                    return;
                  }
                  if (next === value.timeline.name) {
                    setRenaming(undefined);
                    return;
                  }
                  edit.run(async () => {
                    await api.send("PATCH", `timelines/${timelineId}`, { name: next });
                    setRenaming(undefined);
                    announce("Timeline renamed");
                  });
                }}
              >
                <Field label="Timeline name">
                  {(control) => (
                    <TextInput
                      {...control}
                      autoFocus
                      maxLength={120}
                      onChange={(event) => setRenaming(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Escape") {
                          setRenaming(undefined);
                        }
                      }}
                      value={renaming}
                    />
                  )}
                </Field>
                <Button
                  disabled={edit.pending || renaming.trim() === ""}
                  type="submit"
                  variant="primary"
                >
                  Save
                </Button>
                <Button onClick={() => setRenaming(undefined)}>Cancel</Button>
              </form>
            )}

            {notice === undefined ? undefined : (
              <InlineNotice tone="success">{notice}</InlineNotice>
            )}

            {canManage ? (
              <div className="signage-editor__toolbar">
                <div className="signage-editor__toolbar-buttons">
                  <Button
                    data-testid="signage-add-images"
                    disabled={edit.pending}
                    onClick={() => setAdding(true)}
                    variant="primary"
                  >
                    Add images
                  </Button>
                  <Button
                    data-testid="signage-add-rotation"
                    disabled={edit.pending || providers.length === 0}
                    onClick={() => edit.run(() => startRotation(value))}
                  >
                    Add rotation
                  </Button>
                </div>
                <p className="signage-muted">
                  <strong>Add images</strong> puts the pictures you pick in the loop, in order.{" "}
                  <strong>Add rotation</strong>{" "}
                  {providers.some((provider) => provider.providerId !== NATIVE_PROVIDER_ID)
                    ? "adds one slot that shows something different each turn, from your library or another module."
                    : "adds one slot that shows a different picture from your whole library each time its turn comes round, so new images join in by themselves."}
                </p>
              </div>
            ) : undefined}

            <div className="signage-editor__slots">
              <h3 className="signage-editor__subtitle">{`Slides in this loop (${value.slots.length})`}</h3>
              {value.slots.length === 0 ? (
                <EmptyState
                  action={
                    canManage ? (
                      <Button onClick={() => setAdding(true)} variant="primary">
                        Add images
                      </Button>
                    ) : undefined
                  }
                  description={
                    canManage
                      ? "Pick the pictures to show. You can reorder them afterwards."
                      : "Nothing has been added to this timeline yet."
                  }
                  title="This timeline has no slides"
                />
              ) : (
                <ol aria-label="Timeline slots" className="signage-slot-list">
                  {value.slots.map((slot, index) => (
                    <SlotRow
                      busy={edit.pending}
                      canManage={canManage}
                      image={
                        slot.providerId === NATIVE_PROVIDER_ID && slot.itemId !== null
                          ? imageById.get(slot.itemId)
                          : undefined
                      }
                      index={index}
                      key={slot.id}
                      label={slotLabel(slot, value, imageById, providers)}
                      last={index === value.slots.length - 1}
                      onDuration={(durationMs) =>
                        edit.run(() =>
                          api.send("PATCH", `timelines/${timelineId}/slots/${slot.id}`, {
                            durationOverrideMs: durationMs,
                          }),
                        )
                      }
                      onEnabled={(enabled) =>
                        edit.run(() =>
                          api.send("PATCH", `timelines/${timelineId}/slots/${slot.id}`, {
                            enabled,
                          }),
                        )
                      }
                      onMove={(to) =>
                        edit.run(() =>
                          api.send("PUT", `timelines/${timelineId}/slot-order`, {
                            slotIds: swap(
                              value.slots.map((candidate) => candidate.id),
                              index,
                              to,
                            ),
                          }),
                        )
                      }
                      onRemove={() =>
                        edit.run(() =>
                          api.send("DELETE", `timelines/${timelineId}/slots/${slot.id}`),
                        )
                      }
                      origin={slotOrigin(slot, value, providers, settings)}
                      slot={slot}
                    />
                  ))}
                </ol>
              )}
            </div>

            {value.timeline.eligibleFrom === null &&
            value.timeline.eligibleUntil === null ? undefined : (
              <p className="signage-muted">
                {describeEligibility(
                  value.timeline.eligibleFrom,
                  value.timeline.eligibleUntil,
                  settings.timezone,
                )}
              </p>
            )}

            {canManage ? (
              <div className="signage-editor__footer">
                <Button
                  disabled={edit.pending}
                  onClick={() =>
                    edit.run(async () => {
                      await api.send("POST", `timelines/${timelineId}/duplicate`, {
                        name: `${value.timeline.name} (copy)`,
                      });
                      setNotice(
                        `Made “${value.timeline.name} (copy)”. It is in your list of timelines, above.`,
                      );
                      announce(`Made ${value.timeline.name} (copy)`);
                    })
                  }
                >
                  Duplicate
                </Button>
                <Button
                  data-testid="signage-timeline-delete"
                  disabled={edit.pending}
                  onClick={() => setConfirmingDelete(true)}
                  variant="danger"
                >
                  Delete timeline
                </Button>
                <ConfirmationDialog
                  busy={edit.pending}
                  confirmLabel="Delete timeline"
                  data-testid="signage-timeline-delete-dialog"
                  description="Its slides and rotations are deleted with it. Images stay in your library. If it is playing, screens go black."
                  onCancel={() => setConfirmingDelete(false)}
                  onConfirm={() =>
                    edit.run(async () => {
                      await api.send("DELETE", `timelines/${timelineId}`);
                      setConfirmingDelete(false);
                      announce(`Deleted ${value.timeline.name}`);
                      onClose();
                    })
                  }
                  open={confirmingDelete}
                  title={`Delete ${value.timeline.name}?`}
                  tone="destructive"
                />
                <AddImagesDialog
                  folders={folders.state.status === "ready" ? folders.state.value.folders : []}
                  images={imageList}
                  inTimeline={countItems(value.slots)}
                  loading={images.state.status === "loading"}
                  onClose={() => setAdding(false)}
                  onConfirm={async (chosen, progress) => {
                    // One slot per picture, in the order they were picked. Stop at the first refusal:
                    // what was added stays, and the dialog says how far it got.
                    let added = 0;
                    try {
                      for (const image of chosen) {
                        await api.send("POST", `timelines/${timelineId}/slots`, {
                          itemId: image.id,
                          providerId: NATIVE_PROVIDER_ID,
                        });
                        added += 1;
                        progress(added);
                      }
                    } catch (error) {
                      detail.reload();
                      onChanged();
                      throw error;
                    }
                    detail.reload();
                    onChanged();
                    setAdding(false);
                    announce(`Added ${added} ${added === 1 ? "image" : "images"}`);
                  }}
                  open={adding}
                />
                <Dialog
                  actions={<Button onClick={() => setChoosingRotation(undefined)}>Cancel</Button>}
                  data-testid="signage-choose-rotation"
                  onDismiss={() => setChoosingRotation(undefined)}
                  open={choosingRotation !== undefined}
                  title="Add a rotation"
                >
                  <ul className="signage-picker__items">
                    {(choosingRotation ?? []).map((offer) => (
                      <li
                        className="signage-picker__item"
                        key={`${offer.providerId}:${offer.source.id}`}
                      >
                        <span className="signage-picker__item-name">
                          {offer.source.label}
                          <span className="signage-muted">{` · ${providerLabel(offer.providerId, providers)}`}</span>
                          {offer.source.description === undefined ? undefined : (
                            <span className="signage-picker__item-note signage-muted">
                              {offer.source.description}
                            </span>
                          )}
                        </span>
                        <Button
                          onClick={() => {
                            setChoosingRotation(undefined);
                            edit.run(() => addRotation(value, offer.providerId, offer.source));
                          }}
                        >
                          Add
                        </Button>
                      </li>
                    ))}
                  </ul>
                </Dialog>
              </div>
            ) : undefined}
          </div>
        ),
        {
          label: "Loading timeline…",
          onRetry: detail.reload,
          placeholder: <RowsPlaceholder label="Loading timeline…" rows={4} />,
        },
      )}
      <FailureNote failure={edit.failure} />
    </Panel>
  );
}

function slotLabel(
  slot: TimelineSlot,
  detail: TimelineDetail,
  imageById: ReadonlyMap<string, ImageRecord>,
  providers: readonly ProviderHealth[],
): string {
  if (slot.kind === "provider-source") {
    return (
      detail.sources.find((candidate) => candidate.id === slot.sourceId)?.label ?? "Removed source"
    );
  }
  const image =
    slot.providerId === NATIVE_PROVIDER_ID && slot.itemId !== null
      ? imageById.get(slot.itemId)
      : undefined;
  return (
    image?.displayName ?? `${providerLabel(slot.providerId ?? "", providers)} · ${slot.itemId}`
  );
}

interface SlotOrigin {
  /** Where the slide's content comes from, in a few words. */
  readonly description: string | undefined;
  /** How long the slide is shown when the slot sets no length of its own. */
  readonly defaultMilliseconds: number;
}

/** What a slide is and how long it runs, from whichever module provides it. The length is worked out
 * the way the server does: the provider's own, or Signage's image length when it is not running. */
function slotOrigin(
  slot: TimelineSlot,
  detail: TimelineDetail,
  providers: readonly ProviderHealth[],
  settings: SettingsResponse,
): SlotOrigin {
  const rotation = slot.kind === "provider-source";
  const providerId = rotation
    ? detail.sources.find((candidate) => candidate.id === slot.sourceId)?.providerId
    : (slot.providerId ?? undefined);
  const provider = providers.find((candidate) => candidate.providerId === providerId);
  const defaultMilliseconds = provider?.defaultDurationMs ?? settings.nativeImageDurationMs;
  if (providerId === undefined) {
    return { defaultMilliseconds, description: undefined };
  }
  if (providerId !== NATIVE_PROVIDER_ID) {
    return { defaultMilliseconds, description: `From ${providerLabel(providerId, providers)}` };
  }
  return {
    defaultMilliseconds,
    description: rotation ? "A different picture from the library each turn" : "Fixed picture",
  };
}

/** How many times each picture is already a slide, so the picker can say so. */
function countItems(slots: readonly TimelineSlot[]): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const slot of slots) {
    if (slot.kind === "pinned-item" && slot.itemId !== null) {
      counts.set(slot.itemId, (counts.get(slot.itemId) ?? 0) + 1);
    }
  }
  return counts;
}

function SlotRow({
  busy,
  canManage,
  image,
  index,
  label,
  last,
  onDuration,
  onEnabled,
  onMove,
  onRemove,
  origin,
  slot,
}: {
  readonly busy: boolean;
  readonly canManage: boolean;
  readonly image: ImageRecord | undefined;
  readonly index: number;
  readonly label: string;
  readonly last: boolean;
  readonly onDuration: (durationMs: number | null) => void;
  readonly onEnabled: (enabled: boolean) => void;
  readonly onMove: (to: number) => void;
  readonly onRemove: () => void;
  readonly origin: SlotOrigin;
  readonly slot: TimelineSlot;
}): ReactElement {
  const rotation = slot.kind === "provider-source";
  return (
    <li className="signage-slot" data-enabled={slot.enabled}>
      <span aria-hidden="true" className="signage-slot__number">
        {index + 1}
      </span>
      <SlotThumbnail image={image} rotating={rotation} />
      <div className="signage-slot__content">
        <span className="signage-slot__name">{label}</span>
        <span className="signage-slot__meta">
          {rotation ? <Badge tone="info">Rotation</Badge> : undefined}
          {origin.description}
        </span>
      </div>
      {canManage ? (
        <SlideLength
          busy={busy}
          defaultMilliseconds={origin.defaultMilliseconds}
          label={label}
          milliseconds={slot.durationOverrideMs}
          onChange={onDuration}
        />
      ) : (
        <span className="signage-slot__meta">
          {slot.durationOverrideMs === null
            ? `Shown for ${formatDuration(origin.defaultMilliseconds)} (the default)`
            : `Shown for ${formatDuration(slot.durationOverrideMs)}`}
        </span>
      )}
      <div className="signage-slot__controls">
        <Checkbox
          checked={slot.enabled}
          disabled={!canManage || busy}
          label={slot.enabled ? "On" : "Off"}
          onChange={(event) => onEnabled(event.target.checked)}
        />
        {canManage ? (
          <div className="signage-slot__actions">
            <Button
              aria-label={`Move ${label} up`}
              disabled={index === 0 || busy}
              onClick={() => onMove(index - 1)}
            >
              Up
            </Button>
            <Button
              aria-label={`Move ${label} down`}
              disabled={last || busy}
              onClick={() => onMove(index + 1)}
            >
              Down
            </Button>
            <ConfirmButton
              confirmLabel="Remove this slide"
              disabled={busy}
              label="Remove"
              onConfirm={onRemove}
            />
          </div>
        ) : undefined}
      </div>
    </li>
  );
}

/**
 * How long one slide is shown: a small box of seconds, inline with the slide's other controls.
 *
 * It is a number box rather than a drop-down because the choice is a number, because a pop-up list of
 * eight lengths in a row near the foot of a scrolling editor either runs off the window or scrolls
 * inside itself inside the page, and because "use the default" and "exactly 7 seconds" are two
 * different things that a list of numbers cannot tell apart. Empty follows the default and says which
 * it is (the box shows the default as its placeholder, and "default" beside the unit); a number is that
 * many seconds for this slide; Use default puts it back.
 */
export function SlideLength({
  busy,
  defaultMilliseconds,
  label,
  milliseconds,
  onChange,
}: {
  readonly busy: boolean;
  readonly defaultMilliseconds: number;
  readonly label: string;
  readonly milliseconds: number | null;
  readonly onChange: (milliseconds: number | null) => void;
}): ReactElement {
  const saved = milliseconds === null ? "" : secondsText(milliseconds);
  const [draft, setDraft] = useState(saved);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const inputId = useId();
  const unitId = useId();
  // What the server holds is the truth: after a save or a reload the box shows it.
  useEffect(() => {
    setDraft(saved);
    setProblem(undefined);
  }, [saved]);

  const commit = (): void => {
    const parsed = parseSlideLength(draft);
    if (!parsed.ok) {
      setProblem(parsed.message);
      return;
    }
    setProblem(undefined);
    if (parsed.milliseconds !== milliseconds) {
      onChange(parsed.milliseconds);
    }
  };

  return (
    <div className="signage-slot__length">
      <div className="signage-slot__length-box">
        <label className="signage-slot__length-label" htmlFor={inputId}>
          Shown for
        </label>
        <TextInput
          aria-describedby={`${unitId}${problem === undefined ? "" : ` ${inputId}-problem`}`}
          aria-invalid={problem === undefined ? undefined : true}
          aria-label={`Seconds ${label} is shown for`}
          className="signage-slot__length-input"
          disabled={busy}
          id={inputId}
          inputMode="decimal"
          max={SLIDE_LENGTH_MAX_SECONDS}
          min={SLIDE_LENGTH_MIN_SECONDS}
          onBlur={commit}
          onChange={(event) => {
            setDraft(event.target.value);
            setProblem(undefined);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              commit();
            } else if (event.key === "Escape") {
              setDraft(saved);
              setProblem(undefined);
            }
          }}
          placeholder={secondsText(defaultMilliseconds)}
          step="any"
          type="number"
          value={draft}
        />
        <span className="signage-slot__length-unit" id={unitId}>
          {milliseconds === null ? "s, the default" : "s"}
        </span>
        {milliseconds === null ? undefined : (
          <Button
            aria-label={`Use the default length for ${label}`}
            className="signage-slot__length-reset"
            disabled={busy}
            onClick={() => onChange(null)}
            variant="quiet"
          >
            Use default
          </Button>
        )}
      </div>
      {problem === undefined ? undefined : (
        <span className="signage-slot__length-problem" id={`${inputId}-problem`} role="alert">
          {problem}
        </span>
      )}
    </div>
  );
}

function SlotThumbnail({
  image,
  rotating,
}: {
  readonly image: ImageRecord | undefined;
  readonly rotating: boolean;
}): ReactElement {
  const thumbnail = image?.renditions.find((rendition) => rendition.kind === "thumbnail");
  if (thumbnail === undefined) {
    return (
      <span aria-hidden="true" className="signage-thumb signage-thumb--none">
        {rotating ? "⟳" : ""}
      </span>
    );
  }
  return <img alt="" className="signage-thumb" src={thumbnail.url} />;
}

/**
 * Choose pictures from the library, as many as wanted, and put them in the loop in one step.
 *
 * It is a dialog, not a section of the page: what is saved (the slide list behind it) and what is
 * merely available (this grid) are never on screen together, so one can never be mistaken for the
 * other. A picture that is already a slide is marked, and can still be chosen again to appear twice.
 */
function AddImagesDialog({
  folders,
  images,
  inTimeline,
  loading,
  onClose,
  onConfirm,
  open,
}: {
  readonly folders: readonly FolderRecord[];
  readonly images: readonly ImageRecord[];
  readonly inTimeline: ReadonlyMap<string, number>;
  readonly loading: boolean;
  readonly onClose: () => void;
  /** `progress` is told how many have been added so far, so a refusal part-way can say how far it got. */
  readonly onConfirm: (
    chosen: readonly ImageRecord[],
    progress: (added: number) => void,
  ) => Promise<void>;
  readonly open: boolean;
}): ReactElement | null {
  const [selected, setSelected] = useState<readonly string[]>([]);
  const [filter, setFilter] = useState("");
  const [folder, setFolder] = useState<string>("all");
  const [addedSoFar, setAddedSoFar] = useState(0);
  const run = useAction();
  const { clearFailure } = run;
  const search = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (open) {
      setSelected([]);
      setFilter("");
      setFolder("all");
      setAddedSoFar(0);
      clearFailure();
    }
  }, [open, clearFailure]);

  const needle = filter.trim().toLowerCase();
  const inFolder =
    folder === "all"
      ? images
      : images.filter((image) =>
          folder === "none" ? image.folderId === null : image.folderId === folder,
        );
  const shown =
    needle === ""
      ? inFolder
      : inFolder.filter((image) => image.displayName.toLowerCase().includes(needle));
  const byId = new Map(images.map((image) => [image.id, image]));
  const chosen = selected.flatMap((id) => {
    const image = byId.get(id);
    return image === undefined ? [] : [image];
  });
  const repeats = chosen.filter((image) => (inTimeline.get(image.id) ?? 0) > 0).length;
  const allShownSelected = shown.length > 0 && shown.every((image) => selected.includes(image.id));
  const toggle = (id: string): void =>
    setSelected((current) =>
      current.includes(id) ? current.filter((candidate) => candidate !== id) : [...current, id],
    );

  return (
    <Dialog
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            disabled={run.pending || chosen.length === 0}
            onClick={() => {
              setAddedSoFar(0);
              run.run(() => onConfirm(chosen, setAddedSoFar));
            }}
            variant="primary"
          >
            {run.pending
              ? "Adding…"
              : chosen.length === 0
                ? "Add images"
                : `Add ${chosen.length} ${chosen.length === 1 ? "image" : "images"}`}
          </Button>
        </>
      }
      className="signage-dialog--wide"
      data-testid="signage-add-images-dialog"
      description="Ticked pictures go at the end, in the order you tick them."
      initialFocusRef={search}
      onDismiss={onClose}
      open={open}
      title="Add images"
    >
      {loading ? (
        <RowsPlaceholder label="Loading images…" rows={2} />
      ) : images.length === 0 ? (
        <EmptyState
          description="Add pictures on the Images page first."
          title="No images in your library yet"
        />
      ) : (
        <div className="signage-pick">
          <div className="signage-pick__tools">
            <Field label="Find an image">
              {(control) => (
                <TextInput
                  {...control}
                  onChange={(event) => setFilter(event.target.value)}
                  placeholder="Type part of a name"
                  ref={search}
                  type="search"
                  value={filter}
                />
              )}
            </Field>
            {folders.length === 0 ? undefined : (
              <SelectField
                className="signage-pick__folder"
                label="Folder"
                onChange={setFolder}
                options={[
                  { label: "All images", value: "all" },
                  { label: "Not in a folder", value: "none" },
                  ...folders.map((entry) => ({
                    label: `${entry.name} (${entry.imageCount})`,
                    value: entry.id,
                  })),
                ]}
                value={folder}
              />
            )}
            <div className="signage-pick__bulk">
              <Button
                disabled={shown.length === 0}
                onClick={() =>
                  setSelected((current) =>
                    allShownSelected
                      ? current.filter((id) => !shown.some((image) => image.id === id))
                      : [
                          ...current,
                          ...shown.map((image) => image.id).filter((id) => !current.includes(id)),
                        ],
                  )
                }
                variant="quiet"
              >
                {allShownSelected ? "Clear these" : `Select all ${shown.length}`}
              </Button>
              <span aria-live="polite" className="signage-muted">
                {`${chosen.length} chosen`}
              </span>
            </div>
          </div>
          <div className="signage-pick__scroll">
            {shown.length === 0 ? (
              <p className="signage-muted">{`Nothing matches "${filter.trim()}".`}</p>
            ) : (
              <ul aria-label="Images in your library" className="signage-pick__grid">
                {shown.map((image) => {
                  const thumbnail = image.renditions.find(
                    (rendition) => rendition.kind === "thumbnail",
                  );
                  const already = inTimeline.get(image.id) ?? 0;
                  return (
                    <li
                      className="signage-pick__tile"
                      data-selected={selected.includes(image.id)}
                      key={image.id}
                    >
                      <Checkbox
                        checked={selected.includes(image.id)}
                        label={
                          <span className="signage-pick__label">
                            <span className="signage-pick__frame">
                              {thumbnail === undefined ? undefined : (
                                <img alt="" className="signage-pick__thumb" src={thumbnail.url} />
                              )}
                            </span>
                            <span className="signage-pick__name" title={image.displayName}>
                              {image.displayName}
                            </span>
                            <span className="signage-pick__note">
                              {already === 0
                                ? ""
                                : already === 1
                                  ? "Already in this timeline"
                                  : `Already in this timeline ×${already}`}
                            </span>
                          </span>
                        }
                        onChange={() => toggle(image.id)}
                      />
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
          {repeats === 0 ? undefined : (
            <InlineNotice tone="info">
              {`${repeats} of the pictures you chose ${repeats === 1 ? "is" : "are"} already in this timeline. They will be added again, so they play twice per loop.`}
            </InlineNotice>
          )}
          {run.failure === undefined ? undefined : (
            <InlineNotice tone={mayHaveBeenDone(run.failure) ? "warning" : "danger"}>
              {addedSoFar === 0
                ? describeUnsaved(run.failure)
                : mayHaveBeenDone(run.failure)
                  ? `Added at least ${addedSoFar} of ${chosen.length}. Check the timeline before you try again.`
                  : `Added ${addedSoFar} of ${chosen.length} before this stopped. The rest were not added. ${describeFailure(run.failure)}`}
            </InlineNotice>
          )}
        </div>
      )}
    </Dialog>
  );
}

function swap(ids: readonly string[], from: number, to: number): string[] {
  const next = [...ids];
  const moved = next[from];
  const target = next[to];
  if (moved === undefined || target === undefined) {
    return next;
  }
  next[from] = target;
  next[to] = moved;
  return next;
}
