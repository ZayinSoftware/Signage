import type { ModuleUiHostContext } from "@ekklesia/module-ui-sdk";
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
import { type ReactElement, useEffect, useMemo, useRef, useState } from "react";
import type { SignageApi } from "../api.js";
import { useAnnounce } from "../status.js";
import { useAction, useResource, useTick } from "../hooks.js";
import type {
  ChannelGroupView,
  ChannelView,
  SettingsResponse,
  TimelineSummary,
  ViewerHealthView,
} from "../types.js";
import { ProviderDiagnostics } from "./ProviderDiagnostics.js";
import { LivePreview } from "./PreviewPanel.js";
import {
  ConfirmButton,
  describeTransport,
  FailureNote,
  formatSince,
  OnlineBadge,
  RowsPlaceholder,
  renderLoadable,
  SelectField,
} from "./shared.js";

const AUDIENCE_KEY = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u;

/** The name Signage gives a screen the first time it checks in, before anyone has labelled it here.
 * The platform names the screen (Settings → Displays); a module is not told that name (Ekklesia
 * issue #129), so this is not "unnamed", only "named elsewhere". */
export const DEFAULT_DISPLAY_NAME = "New display";

/** Where the platform pairs and names a screen. A host-owned route, linked rather than rebuilt:
 * Signage keeps no copy of the pairing steps. */
export const PLATFORM_DISPLAYS_PATH = "/settings/displays";

/**
 * The key content providers use to pick an audience's version of a slide, derived from the name an
 * operator typed. It is an implementation detail: staff name an audience ("Online"), and only an
 * operator who knows a provider expects a particular key needs the Advanced override.
 */
export function audienceKeyFor(name: string, taken: readonly string[]): string {
  const base =
    name
      .normalize("NFKD")
      .toLowerCase()
      .replace(/[^a-z0-9]+/gu, "-")
      .replace(/^-+|-+$/gu, "")
      .slice(0, 48)
      .replace(/-+$/u, "") || "audience";
  const start = /^[a-z]/u.test(base) ? base : `audience-${base}`;
  const reserved = new Set([...taken, "default"]);
  let candidate = start;
  for (let suffix = 2; reserved.has(candidate); suffix += 1) {
    candidate = `${start}-${suffix}`;
  }
  return candidate;
}

/** What a screen's last reported fault means to a person, falling back to the code itself. */
function describeScreenError(code: string): string {
  switch (code) {
    case "SLIDE_DECODE_FAILED":
      return "A picture could not be shown on this screen";
    case "SLIDE_FETCH_FAILED":
      return "This screen could not download a picture";
    default:
      return code;
  }
}

function groupOf(
  groups: readonly ChannelGroupView[],
  channelId: string | null,
): ChannelGroupView | undefined {
  return channelId === null
    ? undefined
    : groups.find((group) => group.channels.some((channel) => channel.id === channelId));
}

function defaultChannelOf(group: ChannelGroupView): ChannelView | undefined {
  return group.channels.find((channel) => channel.isDefault) ?? group.channels[0];
}

/**
 * The screens, and the groups that play together.
 *
 * Ownership is the page's whole shape. The platform owns pairing and a screen's name and device
 * identity (Settings → Displays), so this page links there instead of explaining it. Signage owns what
 * a screen plays: which group it is in, and which timeline that group is playing.
 *
 * The everyday model is groups. Audiences and content keys — the way a content provider serves one
 * slide in several versions — are real and are kept, but nothing in Signage's image-only world needs
 * them, so they live under Advanced where an existing configuration can still be managed.
 */
export function DisplaysPanel({
  api,
  canManage,
  context,
  onGroupsChanged,
  settings,
}: {
  readonly api: SignageApi;
  readonly canManage: boolean;
  readonly context: ModuleUiHostContext;
  readonly onGroupsChanged?: () => void;
  readonly settings: SettingsResponse;
}): ReactElement {
  const groups = useResource(
    () => api.get<{ groups: readonly ChannelGroupView[] }>("channel-groups"),
    [],
    "channel-groups",
  );
  const viewers = useResource(
    () => api.get<{ viewers: readonly ViewerHealthView[] }>("viewers"),
    [],
    "viewers",
  );
  const timelines = useResource(
    () => api.get<{ timelines: readonly TimelineSummary[] }>("timelines"),
    [],
    "timelines",
  );
  const announce = useAnnounce();
  const edit = useAction(() => {
    groups.reload();
    viewers.reload();
    onGroupsChanged?.();
  });
  const viewerEdit = useAction(viewers.reload);
  const [creating, setCreating] = useState(false);
  const [confirmGroup, setConfirmGroup] = useState<ChannelGroupView | undefined>(undefined);
  const [previewing, setPreviewing] = useState<ViewerHealthView | undefined>(undefined);
  useTick(5000);
  const nowMs = Date.now();
  const readyViewers = viewers.state.status === "ready" ? viewers.state.value.viewers : [];
  const timelineName = (id: string | null): string | undefined =>
    id === null || timelines.state.status !== "ready"
      ? undefined
      : timelines.state.value.timelines.find((timeline) => timeline.id === id)?.name;

  const updateViewer = (viewerId: string, changes: Record<string, string>, done: string): void => {
    viewerEdit.run(async () => {
      await api.send("PATCH", `viewers/${viewerId}`, changes);
      announce(done);
    });
  };
  const removeViewer = (viewerId: string): void => {
    viewerEdit.run(async () => {
      await api.send("DELETE", `viewers/${viewerId}`);
      announce("Display removed from the list");
    });
  };

  return (
    <div className="signage-columns">
      <Panel
        actions={
          <div className="signage-panel-actions">
            <a
              className="ek-button ek-focusable ek-button--secondary signage-link-button"
              data-testid="signage-add-display"
              href={PLATFORM_DISPLAYS_PATH}
            >
              Add display
            </a>
            {canManage ? (
              <Button onClick={() => setCreating(true)} variant="primary">
                New group
              </Button>
            ) : undefined}
          </div>
        }
        description="A group is a set of screens that play the same timeline together, at the same moment. Most churches need only Main. Add a group for screens that should run their own loop, such as a nursery."
        title="Screens and groups"
      >
        {renderLoadable(
          groups.state,
          (value) => {
            const unassigned = readyViewers.filter(
              (viewer) => groupOf(value.groups, viewer.channelId) === undefined,
            );
            const noScreens = viewers.state.status === "ready" && readyViewers.length === 0;
            return (
              <div className="signage-groups" data-testid="signage-groups">
                {noScreens ? (
                  <EmptyState
                    action={
                      <a
                        className="ek-button ek-focusable ek-button--primary signage-link-button"
                        href={PLATFORM_DISPLAYS_PATH}
                      >
                        Add display
                      </a>
                    }
                    description="Pair a screen in Settings → Displays and it will appear here, in the Main group."
                    title="No displays yet"
                  />
                ) : undefined}
                {value.groups.map((group) => {
                  const inGroup = readyViewers.filter(
                    (viewer) => groupOf(value.groups, viewer.channelId)?.id === group.id,
                  );
                  const playing = timelineName(group.playback.activeTimelineId);
                  return (
                    <article className="signage-group" key={group.id}>
                      <header className="signage-group__header">
                        <div className="signage-group__identity">
                          <h3>{group.name}</h3>
                          <p className="signage-group__playing">
                            {group.playback.activeTimelineId === null ? (
                              "Nothing is playing"
                            ) : group.playback.transport === "playing" ? (
                              <>
                                {"Playing "}
                                <strong>{playing ?? "a timeline"}</strong>
                              </>
                            ) : (
                              <>
                                <strong>{playing ?? "A timeline"}</strong>
                                {` is ${describeTransport(group.playback.transport, true).toLowerCase()}`}
                              </>
                            )}
                          </p>
                        </div>
                        {canManage && value.groups.length > 1 ? (
                          <Button
                            aria-label={`Delete group ${group.name}`}
                            disabled={edit.pending}
                            onClick={() => setConfirmGroup(group)}
                            variant="danger"
                          >
                            Delete group
                          </Button>
                        ) : canManage ? (
                          <Badge tone="neutral">Always kept</Badge>
                        ) : undefined}
                      </header>
                      {inGroup.length === 0 ? (
                        <p className="signage-channel__empty">
                          {noScreens
                            ? "No screens yet."
                            : "No screens in this group. Move one here from another group."}
                        </p>
                      ) : (
                        <ul
                          aria-label={`Screens in ${group.name}`}
                          className="signage-display-list"
                        >
                          {inGroup.map((viewer) => (
                            <DisplayRow
                              canManage={canManage}
                              groups={value.groups}
                              key={viewer.id}
                              nowMs={nowMs}
                              onGroupChange={(groupId) => {
                                const target = value.groups.find(
                                  (candidate) => candidate.id === groupId,
                                );
                                const channel =
                                  target === undefined ? undefined : defaultChannelOf(target);
                                if (channel !== undefined) {
                                  updateViewer(
                                    viewer.id,
                                    { channelId: channel.id },
                                    `Moved to ${target?.name ?? "the group"}`,
                                  );
                                }
                              }}
                              onLabel={(name) => updateViewer(viewer.id, { name }, "Label saved")}
                              onPreview={() => setPreviewing(viewer)}
                              onRemove={() => removeViewer(viewer.id)}
                              viewer={viewer}
                            />
                          ))}
                        </ul>
                      )}
                    </article>
                  );
                })}

                {unassigned.length === 0 ? undefined : (
                  <section className="signage-group signage-unassigned">
                    <header className="signage-group__header">
                      <div className="signage-group__identity">
                        <h3>Not in a group</h3>
                        <p className="signage-group__playing">
                          These screens play nothing until they are put in a group.
                        </p>
                      </div>
                    </header>
                    <ul aria-label="Screens not in a group" className="signage-display-list">
                      {unassigned.map((viewer) => (
                        <DisplayRow
                          canManage={canManage}
                          groups={value.groups}
                          key={viewer.id}
                          nowMs={nowMs}
                          onGroupChange={(groupId) => {
                            const target = value.groups.find(
                              (candidate) => candidate.id === groupId,
                            );
                            const channel =
                              target === undefined ? undefined : defaultChannelOf(target);
                            if (channel !== undefined) {
                              updateViewer(
                                viewer.id,
                                { channelId: channel.id },
                                "Moved to a group",
                              );
                            }
                          }}
                          onLabel={(name) => updateViewer(viewer.id, { name }, "Label saved")}
                          onPreview={undefined}
                          onRemove={() => removeViewer(viewer.id)}
                          viewer={viewer}
                        />
                      ))}
                    </ul>
                  </section>
                )}

                <ConfirmationDialog
                  busy={edit.pending}
                  confirmLabel="Delete group"
                  data-testid="signage-group-delete-dialog"
                  description={
                    confirmGroup === undefined
                      ? undefined
                      : `Its playback history will be removed. Screens in it will move to ${
                          value.groups.find((candidate) => candidate.id !== confirmGroup.id)
                            ?.name ?? "another group"
                        }.`
                  }
                  onCancel={() => setConfirmGroup(undefined)}
                  onConfirm={() => {
                    if (confirmGroup === undefined) {
                      return;
                    }
                    const target = confirmGroup;
                    edit.run(async () => {
                      await api.send("DELETE", `channel-groups/${target.id}`);
                      setConfirmGroup(undefined);
                      announce(`Group "${target.name}" deleted`);
                    });
                  }}
                  open={confirmGroup !== undefined}
                  title={
                    confirmGroup === undefined ? "Delete group?" : `Delete ${confirmGroup.name}?`
                  }
                  tone="destructive"
                />
                <PreviewDialog
                  api={api}
                  context={context}
                  groups={value.groups}
                  onClose={() => setPreviewing(undefined)}
                  viewer={previewing}
                />
              </div>
            );
          },
          {
            label: "Loading screens and groups…",
            onRetry: groups.reload,
            placeholder: <RowsPlaceholder label="Loading screens and groups…" rows={2} />,
          },
        )}
        {renderLoadable(viewers.state, () => null, {
          label: "Loading displays…",
          onRetry: viewers.reload,
          placeholder: null,
        })}
        <FailureNote failure={edit.failure} />
        <FailureNote failure={viewerEdit.failure} />
      </Panel>

      {groups.state.status === "ready" && (canManage || hasAudiences(groups.state.value.groups)) ? (
        <AudiencesAdvanced
          api={api}
          canManage={canManage}
          edit={edit}
          groups={groups.state.value.groups}
          nowMs={nowMs}
          onAssign={(viewerId, channelId) =>
            updateViewer(viewerId, { channelId }, "Audience changed")
          }
          viewers={readyViewers}
        />
      ) : undefined}

      <ProviderDiagnostics api={api} context={context} settings={settings} />

      <NewGroupDialog
        api={api}
        onClose={() => setCreating(false)}
        onCreated={(name) => {
          setCreating(false);
          groups.reload();
          onGroupsChanged?.();
          announce(`Group "${name}" created`);
        }}
        open={creating}
      />
    </div>
  );
}

function hasAudiences(groups: readonly ChannelGroupView[]): boolean {
  return groups.some((group) => group.channels.some((channel) => !channel.isDefault));
}

/** One screen: who it is, whether it is on, which group it plays in, and what can be done with it. */
function DisplayRow({
  canManage,
  groups,
  nowMs,
  onGroupChange,
  onLabel,
  onPreview,
  onRemove,
  viewer,
}: {
  readonly canManage: boolean;
  readonly groups: readonly ChannelGroupView[];
  readonly nowMs: number;
  readonly onGroupChange: (groupId: string) => void;
  readonly onLabel: (name: string) => void;
  readonly onPreview: (() => void) | undefined;
  readonly onRemove: () => void;
  readonly viewer: ViewerHealthView;
}): ReactElement {
  const [labelling, setLabelling] = useState<string | undefined>(undefined);
  const group = groupOf(groups, viewer.channelId);
  const channel = group?.channels.find((candidate) => candidate.id === viewer.channelId);
  const labelled = viewer.name !== DEFAULT_DISPLAY_NAME;
  const kind = viewer.deviceId === null ? "Signed-in browser" : "Paired screen";
  const suffix = (viewer.deviceId ?? viewer.id).replace(/[^a-z0-9]/giu, "").slice(-4);
  const save = (): void => {
    if (labelling !== undefined && labelling.trim() !== "") {
      onLabel(labelling.trim());
      setLabelling(undefined);
    }
  };
  return (
    <li className="signage-display" data-testid={`signage-display-${viewer.id}`}>
      <div className="signage-display__identity">
        {labelling === undefined ? (
          <>
            <span className="signage-display__name">{labelled ? viewer.name : kind}</span>
            <span className="signage-display__meta">
              {labelled
                ? kind
                : viewer.deviceId === null
                  ? `Opened by someone signed in, not a paired screen · ID …${suffix}`
                  : `Named in Settings → Displays · ID …${suffix}`}
            </span>
          </>
        ) : (
          <Field label="Label in Signage">
            {(control) => (
              <TextInput
                {...control}
                autoFocus
                maxLength={120}
                onChange={(event) => setLabelling(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    setLabelling(undefined);
                  } else if (event.key === "Enter") {
                    save();
                  }
                }}
                value={labelling}
              />
            )}
          </Field>
        )}
        <div className="signage-display__badges">
          <OnlineBadge online={viewer.online} />
          <span className="signage-display__meta">{`Seen ${formatSince(viewer.lastSeenAtMs, nowMs)}`}</span>
          {channel === undefined || channel.isDefault ? undefined : (
            <Badge tone="info">{`Audience: ${channel.name}`}</Badge>
          )}
        </div>
        {viewer.lastError === null ? undefined : (
          <span className="signage-display__error" title={viewer.lastError.detail ?? undefined}>
            {describeScreenError(viewer.lastError.code)}
          </span>
        )}
        {viewer.cachedAssetCount > 0 ? (
          <span className="signage-display__meta">
            {`${viewer.cachedAssetCount} ${viewer.cachedAssetCount === 1 ? "picture" : "pictures"} saved on the screen`}
          </span>
        ) : undefined}
      </div>
      {canManage ? (
        <SelectField
          className="signage-display__group"
          label="Plays in group"
          onChange={onGroupChange}
          options={[
            ...(group === undefined ? [{ label: "Choose a group…", value: "" }] : []),
            ...groups.map((candidate) => ({ label: candidate.name, value: candidate.id })),
          ]}
          value={group?.id ?? ""}
        />
      ) : (
        <span className="signage-display__meta">{`Plays in ${group?.name ?? "no group"}`}</span>
      )}
      <div className="signage-display__actions">
        {onPreview === undefined || viewer.channelId === null ? undefined : (
          <Button aria-label={`Preview ${labelled ? viewer.name : kind}`} onClick={onPreview}>
            Preview
          </Button>
        )}
        {canManage && labelling === undefined ? (
          <Button
            aria-label={`Label ${labelled ? viewer.name : kind}`}
            onClick={() => setLabelling(labelled ? viewer.name : "")}
            variant="quiet"
          >
            Label
          </Button>
        ) : undefined}
        {labelling === undefined ? undefined : (
          <>
            <Button disabled={labelling.trim() === ""} onClick={save} variant="primary">
              Save
            </Button>
            <Button onClick={() => setLabelling(undefined)}>Cancel</Button>
          </>
        )}
        {canManage && !viewer.online && labelling === undefined ? (
          // Only an offline entry: a screen that is still connected would simply reappear.
          <ConfirmButton
            confirmLabel="Remove from the list"
            label="Remove"
            onConfirm={onRemove}
            testId={`signage-display-remove-${viewer.id}`}
          />
        ) : undefined}
      </div>
    </li>
  );
}

/** A screen's preview, in a dialog: what its group's channel is showing now, from the display's own
 * renderer. Nothing about the screen itself is probed; a preview is what the content is, not whether
 * the television is on. */
function PreviewDialog({
  api,
  context,
  groups,
  onClose,
  viewer,
}: {
  readonly api: SignageApi;
  readonly context: ModuleUiHostContext;
  readonly groups: readonly ChannelGroupView[];
  readonly onClose: () => void;
  readonly viewer: ViewerHealthView | undefined;
}): ReactElement {
  const group = viewer === undefined ? undefined : groupOf(groups, viewer.channelId);
  return (
    <Dialog
      actions={<Button onClick={onClose}>Close</Button>}
      className="signage-dialog--preview"
      data-testid="signage-preview-dialog"
      description={
        group === undefined
          ? undefined
          : `What the screens in ${group.name} are showing now, drawn by the display's own code.`
      }
      onDismiss={onClose}
      open={viewer !== undefined}
      title="Preview"
    >
      {viewer === undefined ? undefined : (
        <LivePreview api={api} channelId={viewer.channelId ?? undefined} context={context} />
      )}
    </Dialog>
  );
}

/** Naming a group is one question, so it is one small dialog. */
function NewGroupDialog({
  api,
  onClose,
  onCreated,
  open,
}: {
  readonly api: SignageApi;
  readonly onClose: () => void;
  readonly onCreated: (name: string) => void;
  readonly open: boolean;
}): ReactElement {
  const [name, setName] = useState("");
  const input = useRef<HTMLInputElement | null>(null);
  const create = useAction();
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
      await api.send("POST", "channel-groups", { name: trimmed });
      onCreated(trimmed);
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
            {create.pending ? "Creating…" : "Create group"}
          </Button>
        </>
      }
      data-testid="signage-new-group-dialog"
      description="Screens in one group play together. Give it a name that says where or what, like Nursery hallway."
      initialFocusRef={input}
      onDismiss={onClose}
      open={open}
      title="New group"
    >
      <form
        className="signage-dialog-form"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <Field label="Group name">
          {(control) => (
            <TextInput
              {...control}
              maxLength={120}
              onChange={(event) => setName(event.target.value)}
              placeholder="Nursery hallway"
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

/**
 * Audiences, kept and out of the way.
 *
 * An audience is one rendering of a group's clock for a content provider that serves a slide in
 * several versions. Signage's own images look the same for every audience, so nothing needs one today
 * and the everyday page never mentions them. Existing audiences, and the screens assigned to them,
 * stay fully manageable here; the data and the API are untouched.
 */
function AudiencesAdvanced({
  api,
  canManage,
  edit,
  groups,
  nowMs: _nowMs,
  onAssign,
  viewers,
}: {
  readonly api: SignageApi;
  readonly canManage: boolean;
  readonly edit: ReturnType<typeof useAction>;
  readonly groups: readonly ChannelGroupView[];
  readonly nowMs: number;
  readonly onAssign: (viewerId: string, channelId: string) => void;
  readonly viewers: readonly ViewerHealthView[];
}): ReactElement {
  const announce = useAnnounce();
  const [draft, setDraft] = useState<{ groupId: string; key: string; name: string }>({
    groupId: "",
    key: "",
    name: "",
  });
  const used = hasAudiences(groups);
  const channelChoices = useMemo(
    () =>
      groups.flatMap((group) =>
        group.channels.map((channel) => ({
          label: groups.length > 1 ? `${group.name} · ${channel.name}` : channel.name,
          value: channel.id,
        })),
      ),
    [groups],
  );
  return (
    <details
      className="signage-advanced signage-audiences-advanced"
      data-testid="signage-audiences"
      open={used}
    >
      <summary>Advanced: audiences</summary>
      <p className="signage-muted">
        An audience is a different version of a group's slides for a particular set of screens, for
        a content source that offers one (for example, wording for people watching online).
        Signage's own images look the same for every audience, so you only need this if you already
        use them.
      </p>
      {groups.map((group) => (
        <section className="signage-channel-list" key={group.id}>
          <h3 className="signage-audiences-advanced__group">{group.name}</h3>
          {group.channels.map((channel) => {
            const assigned = viewers.filter((viewer) => viewer.channelId === channel.id);
            return (
              <article className="signage-channel" key={channel.id}>
                <header className="signage-channel__header">
                  <div>
                    <h4>{channel.name}</h4>
                    <div className="signage-channel__meta">
                      {channel.isDefault ? (
                        <Badge tone="success">Default audience</Badge>
                      ) : undefined}
                      <Badge tone="neutral">
                        {`${assigned.length} display${assigned.length === 1 ? "" : "s"}`}
                      </Badge>
                    </div>
                  </div>
                  {canManage && !channel.isDefault ? (
                    <ConfirmButton
                      confirmLabel={
                        assigned.length === 0
                          ? `Remove ${channel.name}`
                          : `Remove ${channel.name} and move its displays to the default audience`
                      }
                      disabled={edit.pending}
                      label="Remove audience"
                      onConfirm={() =>
                        edit.run(async () => {
                          await api.send("DELETE", `channels/${channel.id}`);
                          announce(`Audience "${channel.name}" removed`);
                        })
                      }
                      testId={`signage-channel-remove-${channel.id}`}
                    />
                  ) : undefined}
                </header>
              </article>
            );
          })}
          {canManage ? (
            <form
              className="signage-channel-form"
              data-testid="signage-add-channel"
              onSubmit={(event) => {
                event.preventDefault();
                const own = draft.groupId === group.id ? draft : undefined;
                const key = own?.key.trim() ?? "";
                if (
                  edit.pending ||
                  own === undefined ||
                  own.name.trim() === "" ||
                  (key !== "" && (!AUDIENCE_KEY.test(key) || key === "default"))
                ) {
                  return;
                }
                const name = own.name.trim();
                edit.run(async () => {
                  await api.send("POST", `channel-groups/${group.id}/channels`, {
                    key:
                      key ||
                      audienceKeyFor(
                        name,
                        group.channels.map((channel) => channel.key),
                      ),
                    name,
                  });
                  setDraft({ groupId: "", key: "", name: "" });
                  announce(`Audience "${name}" added`);
                });
              }}
            >
              <div className="signage-channel-form__heading">
                <h4>{`Add an audience to ${group.name}`}</h4>
                <span>The default audience always remains.</span>
              </div>
              <Field
                hint="Shown when you assign displays, for example Online."
                label="Audience name"
              >
                {(control) => (
                  <TextInput
                    {...control}
                    maxLength={120}
                    onChange={(event) =>
                      setDraft((current) => ({
                        groupId: group.id,
                        key: current.groupId === group.id ? current.key : "",
                        name: event.target.value,
                      }))
                    }
                    placeholder="Online"
                    value={draft.groupId === group.id ? draft.name : ""}
                  />
                )}
              </Field>
              <details className="signage-advanced">
                <summary>Content key</summary>
                <Field
                  hint={`Only needed when a content module expects a particular key. Leave empty to use ${audienceKeyFor(
                    draft.groupId === group.id ? draft.name : "",
                    group.channels.map((channel) => channel.key),
                  )}.`}
                  label="Content key"
                >
                  {(control) => (
                    <TextInput
                      {...control}
                      maxLength={64}
                      onChange={(event) =>
                        setDraft((current) => ({
                          groupId: group.id,
                          key: event.target.value,
                          name: current.groupId === group.id ? current.name : "",
                        }))
                      }
                      pattern="[a-z][a-z0-9]*(?:-[a-z0-9]+)*"
                      value={draft.groupId === group.id ? draft.key : ""}
                    />
                  )}
                </Field>
              </details>
              <Button
                disabled={
                  edit.pending ||
                  draft.groupId !== group.id ||
                  draft.name.trim() === "" ||
                  (draft.key.trim() !== "" &&
                    (!AUDIENCE_KEY.test(draft.key.trim()) || draft.key.trim() === "default"))
                }
                type="submit"
                variant="primary"
              >
                Add audience
              </Button>
            </form>
          ) : undefined}
        </section>
      ))}
      {canManage && used && viewers.length > 0 ? (
        <section className="signage-audiences-advanced__assign">
          <h3 className="signage-audiences-advanced__group">Which audience each screen plays</h3>
          {viewers.map((viewer) => (
            <SelectField
              key={viewer.id}
              label={
                viewer.name === DEFAULT_DISPLAY_NAME
                  ? `${viewer.deviceId === null ? "Signed-in browser" : "Paired screen"} …${(viewer.deviceId ?? viewer.id).replace(/[^a-z0-9]/giu, "").slice(-4)}`
                  : viewer.name
              }
              onChange={(channelId) => onAssign(viewer.id, channelId)}
              options={[
                ...(viewer.channelId === null ? [{ label: "Choose an audience…", value: "" }] : []),
                ...channelChoices,
              ]}
              value={viewer.channelId ?? ""}
            />
          ))}
        </section>
      ) : undefined}
    </details>
  );
}
