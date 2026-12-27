import type { ModuleUiHostContext } from "@ekklesia/module-ui-sdk";
import { ActionBar, Badge, Button, EmptyState, Panel, Skeleton, SkeletonGroup } from "@ekklesia/ui";
import { type ReactElement, useEffect, useRef, useState } from "react";
import type { SignageApi } from "../api.js";
import { useAction, useResource, useTick } from "../hooks.js";
import type {
  ChannelGroupView,
  ImageRecord,
  PlaybackDetailView,
  PlaybackSnapshotView,
  ProviderHealth,
  SettingsResponse,
  TimelineSummary,
} from "../types.js";
import { PreviewPanel } from "./PreviewPanel.js";
import {
  describeTransport,
  FailureNote,
  formatDuration,
  formatInstant,
  NATIVE_PROVIDER_ID,
  providerLabel,
  RowsPlaceholder,
  renderLoadable,
  SelectField,
} from "./shared.js";

/**
 * Live transport for one channel group.
 *
 * Every control here is the same operation the `signage.playback` capability exposes, over the same
 * serialized service — a volunteer with a phone and an operator at this screen are pressing the same
 * button, and neither can produce a state the other did not ask for.
 */
export function PlaybackPanel({
  api,
  context,
  settings,
  canControl,
  groupId,
  onGroupChange,
}: {
  readonly api: SignageApi;
  readonly context: ModuleUiHostContext;
  readonly settings: SettingsResponse;
  readonly canControl: boolean;
  readonly groupId: string | undefined;
  readonly onGroupChange: (groupId: string) => void;
}): ReactElement {
  const groups = useResource(
    () => api.get<{ groups: readonly ChannelGroupView[] }>("channel-groups"),
    [],
    "channel-groups",
  );
  const timelines = useResource(
    () => api.get<{ timelines: readonly TimelineSummary[] }>("timelines"),
    [],
    "timelines",
  );
  const detail = useResource(
    () =>
      groupId === undefined
        ? Promise.resolve(undefined)
        : api.get<PlaybackDetailView>(`playback/${groupId}`),
    [groupId],
    groupId === undefined ? undefined : `playback/${groupId}`,
  );
  const command = useAction(() => {
    detail.reload();
    groups.reload();
  });
  const [activateId, setActivateId] = useState("");
  const previewChannelId =
    groups.state.status === "ready"
      ? (groups.state.value.groups
          .find((group) => group.id === groupId)
          ?.channels.find((channel) => channel.isDefault)?.id ?? undefined)
      : undefined;
  // A one-second tick so the remaining time counts down rather than sitting still between refreshes.
  useTick(1000);
  useManagementUpdates(context, groupId, () => {
    detail.reload();
    groups.reload();
  });

  function run(path: string, body?: unknown): void {
    if (groupId === undefined) {
      return;
    }
    command.run(() => api.send("POST", `playback/${groupId}/${path}`, body));
  }

  function timelineLabel(timelineId: string): string {
    if (timelines.state.status !== "ready") {
      return timelineId;
    }
    return (
      timelines.state.value.timelines.find((timeline) => timeline.id === timelineId)?.name ??
      timelineId
    );
  }

  const images = useResource(
    () => api.get<{ images: readonly ImageRecord[] }>("images"),
    [],
    "images",
  );
  const imageById = new Map(
    images.state.status === "ready"
      ? images.state.value.images.map((image) => [image.id, image])
      : [],
  );
  // A native image is known by the name it has now, and another module's item by the one it had when it
  // was shown. Only an item with no name at all is known by its identifier.
  function itemLabel(item: {
    readonly itemId: string;
    readonly itemLabel: string | null;
    readonly providerId: string;
  }): string {
    const image = item.providerId === NATIVE_PROVIDER_ID ? imageById.get(item.itemId) : undefined;
    return image?.displayName ?? item.itemLabel ?? item.itemId;
  }
  const providers = useResource(
    () => api.get<{ providers: readonly ProviderHealth[] }>("providers"),
    [],
    "providers",
  );
  const providerList = providers.state.status === "ready" ? providers.state.value.providers : [];
  const timelinesLink = context.navigation?.link("timelines");
  const groupList = groups.state.status === "ready" ? groups.state.value.groups : [];

  return (
    <div className="signage-columns signage-playback-layout">
      <Panel
        actions={
          groupList.length > 1 ? (
            <SelectField
              className="signage-group-select"
              label="Channel group"
              onChange={onGroupChange}
              options={groupList.map((group) => ({ label: group.name, value: group.id }))}
              value={groupId ?? ""}
            />
          ) : groupList[0] === undefined ? undefined : (
            <span className="signage-chip-slot">
              <Badge tone="neutral">{groupList[0].name}</Badge>
            </span>
          )
        }
        description="Every screen in this group shows the same slide."
        title="On screen now"
      >
        {groupId === undefined
          ? renderLoadable(groups.state, () => <EmptyState title="No channel group selected" />, {
              label: "Loading groups…",
              onRetry: groups.reload,
              placeholder: <RowsPlaceholder label="Loading playback…" rows={2} />,
            })
          : renderLoadable(
              detail.state,
              (value) =>
                value === undefined ? (
                  <EmptyState title="No channel group selected" />
                ) : (
                  <div className="signage-playback" data-testid="signage-playback">
                    <div className="signage-playback__status">
                      {value.snapshot.activeTimelineId === null ? undefined : (
                        <Badge tone="success">
                          {`Active: ${timelineLabel(value.snapshot.activeTimelineId)}`}
                        </Badge>
                      )}
                      <Badge
                        tone={
                          value.snapshot.transport === "playing"
                            ? "success"
                            : value.snapshot.transport === "idle"
                              ? "warning"
                              : "info"
                        }
                      >
                        {describeTransport(
                          value.snapshot.transport,
                          value.snapshot.activeTimelineId !== null,
                        )}
                      </Badge>
                      {value.snapshot.blackout ? <Badge tone="danger">Blackout</Badge> : undefined}
                      {value.current?.stale === true ? (
                        <Badge tone="warning">Out of date</Badge>
                      ) : undefined}
                      {value.current?.withdrawn === true ? (
                        <Badge tone="warning">No longer available</Badge>
                      ) : undefined}
                      {value.snapshot.pendingTimelineId === null ? undefined : (
                        <Badge tone="info">Starts at the next slot</Badge>
                      )}
                    </div>

                    {value.current === null ? (
                      <EmptyState
                        action={
                          timelinesLink === undefined ? undefined : (
                            <a
                              className="ek-button ek-focusable ek-button--secondary signage-link-button"
                              {...timelinesLink}
                            >
                              Choose a timeline
                            </a>
                          )
                        }
                        description={nothingOnScreen(value.snapshot)}
                        title="Nothing on screen"
                      />
                    ) : (
                      <section className="signage-playback__now">
                        <div className="signage-playback__item">
                          <PlaybackThumbnail
                            image={
                              value.current.providerId === NATIVE_PROVIDER_ID
                                ? imageById.get(value.current.itemId)
                                : undefined
                            }
                          />
                          <h3>{itemLabel(value.current)}</h3>
                        </div>
                        <dl className="signage-playback__current" data-testid="signage-current">
                          <dt>Source</dt>
                          <dd>{providerLabel(value.current.providerId, providerList)}</dd>
                          <dt>Item</dt>
                          <dd>{itemLabel(value.current)}</dd>
                          <dt>Shown for</dt>
                          <dd>{formatDuration(value.current.durationMs)}</dd>
                          <dt>Time left</dt>
                          <dd data-testid="signage-remaining">
                            {value.snapshot.remainingMs === null
                              ? "—"
                              : formatDuration(value.snapshot.remainingMs)}
                          </dd>
                          <dt>Started</dt>
                          <dd>{formatInstant(value.current.startedAtMs, settings.timezone)}</dd>
                        </dl>
                      </section>
                    )}

                    {canControl ? (
                      <ActionBar
                        className="signage-playback__controls"
                        data-testid="signage-controls"
                        label="Playback controls"
                      >
                        <Button disabled={command.pending} onClick={() => run("previous")}>
                          Previous
                        </Button>
                        {value.snapshot.transport === "paused" ? (
                          <Button
                            disabled={command.pending}
                            onClick={() => run("resume")}
                            variant="primary"
                          >
                            Resume
                          </Button>
                        ) : (
                          <Button disabled={command.pending} onClick={() => run("pause")}>
                            Pause
                          </Button>
                        )}
                        <Button disabled={command.pending} onClick={() => run("next")}>
                          Next
                        </Button>
                        <Button
                          aria-pressed={value.snapshot.blackout}
                          disabled={command.pending}
                          onClick={() => run("blackout", { on: !value.snapshot.blackout })}
                          variant={value.snapshot.blackout ? "primary" : "secondary"}
                        >
                          {value.snapshot.blackout ? "End blackout" : "Blackout"}
                        </Button>
                        {value.snapshot.staticAssetId === null ? undefined : (
                          <Button
                            disabled={command.pending}
                            onClick={() => run("static", { assetId: null })}
                          >
                            Release hold
                          </Button>
                        )}
                        <Button
                          disabled={command.pending}
                          onClick={() => run("reload")}
                          variant="quiet"
                        >
                          Reload content
                        </Button>
                      </ActionBar>
                    ) : undefined}

                    {canControl ? (
                      <div className="signage-playback__activate">
                        {renderLoadable(
                          timelines.state,
                          (loaded) =>
                            loaded.timelines.length === 0 ? (
                              <p className="signage-muted">
                                There are no timelines yet. Create one on the Timelines page, then
                                come back to play it.
                              </p>
                            ) : (
                              <>
                                <SelectField
                                  className="signage-playback__choose"
                                  label="Play a timeline"
                                  onChange={setActivateId}
                                  options={[
                                    { label: "Choose a timeline…", value: "" },
                                    ...loaded.timelines.map((timeline) => ({
                                      label: timeline.name,
                                      value: timeline.id,
                                    })),
                                  ]}
                                  value={activateId}
                                />
                                <Button
                                  disabled={command.pending || activateId === ""}
                                  onClick={() =>
                                    run("activate", {
                                      timelineId: activateId,
                                      when: "now",
                                    })
                                  }
                                  variant="primary"
                                >
                                  Play now
                                </Button>
                                <Button
                                  disabled={command.pending || activateId === ""}
                                  onClick={() =>
                                    run("activate", {
                                      timelineId: activateId,
                                      when: "next-boundary",
                                    })
                                  }
                                >
                                  At next slot
                                </Button>
                              </>
                            ),
                          {
                            label: "Loading timelines…",
                            onRetry: timelines.reload,
                            placeholder: <RowsPlaceholder label="Loading timelines…" rows={1} />,
                          },
                        )}
                      </div>
                    ) : undefined}

                    {value.history.length === 0 ? undefined : (
                      <div className="signage-playback__history">
                        <h3 className="signage-editor__subtitle">Recently played</h3>
                        <ul className="ek-list">
                          {value.history.slice(0, 5).map((entry) => (
                            <li className="ek-list__item signage-row" key={entry.id}>
                              <span className="signage-row__name">{itemLabel(entry)}</span>
                              <span className="signage-playback__history-meta">
                                {`${providerLabel(entry.providerId, providerList)} · ${formatInstant(entry.startedAtMs, settings.timezone)}`}
                              </span>
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </div>
                ),
              {
                label: "Loading playback…",
                onRetry: detail.reload,
                placeholder: <PlaybackPlaceholder />,
              },
            )}
        <FailureNote failure={command.failure} />
      </Panel>

      <PreviewPanel
        api={api}
        channelId={previewChannelId}
        context={context}
        loading={groups.state.status === "loading"}
      />
    </div>
  );
}

/** Why nothing is up, and what that looks like on the screens (ADR 0019). */
function nothingOnScreen(snapshot: PlaybackSnapshotView): string {
  if (snapshot.activeTimelineId === null) {
    return "No timeline is playing. Screens are black until one is chosen.";
  }
  return snapshot.emptyBecause === "content-failed"
    ? "This timeline's content can't be loaded right now. Signage keeps trying."
    : "The timeline has nothing to show right now. Screens are black until it does.";
}

/** What the playback panel looks like before its first answer: a block for each part of the real
 * thing, at about its height, so the preview below it is not pushed down when the answer arrives. */
function PlaybackPlaceholder(): ReactElement {
  return (
    <SkeletonGroup className="signage-placeholder" label="Loading playback…">
      <Skeleton height="2rem" shape="block" />
      <Skeleton height="11rem" shape="block" />
      <Skeleton height="6rem" shape="block" />
      <Skeleton height="6rem" shape="block" />
    </SkeletonGroup>
  );
}

/** The slide that is on screen, as a small picture beside its name. Another module's content has
 * no thumbnail Signage can draw, so it gets a neutral tile rather than a broken image. */
function PlaybackThumbnail({ image }: { readonly image: ImageRecord | undefined }): ReactElement {
  const thumbnail = image?.renditions.find((rendition) => rendition.kind === "thumbnail");
  return thumbnail === undefined ? (
    <span
      aria-hidden="true"
      className="signage-playback__thumbnail signage-playback__thumbnail--none"
    />
  ) : (
    <img alt="" className="signage-playback__thumbnail" src={thumbnail.url} />
  );
}

/**
 * Follows Signage's management realtime channel, which carries revisions only (ADR 0005), and asks
 * for fresh detail when this group's playback actually changed — so "Now showing" follows the wall
 * instead of freezing until an operator presses something. One subscription per mounted panel,
 * closed when the panel goes away.
 */
function useManagementUpdates(
  context: ModuleUiHostContext,
  groupId: string | undefined,
  onChange: () => void,
): void {
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  useEffect(() => {
    if (groupId === undefined) {
      return;
    }
    let seen: string | undefined;
    const subscription = context.realtime.subscribe("management-state", {
      onSnapshot: (payload) => observe(payload),
      onUpdate: (payload) => observe(payload),
    });
    function observe(payload: unknown): void {
      const groups = (payload as { groups?: unknown } | null)?.groups;
      if (!Array.isArray(groups)) {
        return;
      }
      const mine = groups.find((group: { groupId?: unknown }) => group?.groupId === groupId) as
        | { revision?: unknown; selectionRevision?: unknown }
        | undefined;
      if (!mine) {
        return;
      }
      const marker = `${String(mine.revision)}:${String(mine.selectionRevision)}`;
      if (seen !== undefined && marker !== seen) {
        onChangeRef.current();
      }
      seen = marker;
    }
    return () => subscription.close();
  }, [context, groupId]);
}
