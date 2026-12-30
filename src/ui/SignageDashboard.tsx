import type { ModuleUiHostContext } from "@ekklesia/module-ui-sdk";
import { EkklesiaUiStyles, EmptyState, PageHeader, Skeleton, SkeletonGroup } from "@ekklesia/ui";
import { type ReactElement, type ReactNode, useContext, useMemo, useState } from "react";
import { createSignageApi } from "./api.js";
import { AnnounceProvider } from "./status.js";
import { createResourceCache, ResourceCacheContext, useResource } from "./hooks.js";
import {
  resolveSignagePage,
  type SignagePageId,
  useCanonicalRoute,
  useModuleLocation,
} from "./navigation.js";
import { DisplaysPanel } from "./panels/DisplaysPanel.js";
import { ImagesPanel } from "./panels/ImagesPanel.js";
import { PlaybackPanel } from "./panels/PlaybackPanel.js";
import { renderLoadable } from "./panels/shared.js";
import { TimelinesPanel } from "./panels/TimelinesPanel.js";
import type { ChannelGroupView, SettingsResponse } from "./types.js";

/** What each screen is called and what it is for. The sidebar names the same pages (the manifest's
 * labels); this is the page's own heading, so a person who followed a link always knows where they
 * are. Plain language: no provider, renderer, or revision. */
const PAGE_HEADINGS: Readonly<
  Record<SignagePageId, { readonly title: string; readonly description: string }>
> = Object.freeze({
  displays: {
    description: "Connect screens, group them, and choose what each one plays.",
    title: "Displays",
  },
  images: {
    description: "The pictures your timelines can show.",
    title: "Images",
  },
  playback: {
    description: "See what is on your screens now, and control it.",
    title: "Playback",
  },
  timelines: {
    description: "Build loops of slides, and choose which one plays.",
    title: "Timelines",
  },
});

/**
 * The Signage management screen.
 *
 * Host-neutral by construction: every value comes from the host context, and nothing here hardcodes
 * a URL, an origin, or a global. Presentation is entirely the platform's shared elements plus
 * Signage's own stylesheet, so this looks like the rest of Ekklesia without copying a colour.
 *
 * Which screen shows is the host's decision, not this component's: the Dashboard's sidebar lists
 * Signage's pages (declared in `ekklesia.module.json`), owns the address bar, and tells the module
 * where it is through `context.navigation`. There is no tab strip or router here, and moving between
 * pages never remounts this component, so the shared resource cache below outlives every move.
 *
 * Permission checks here decide what an operator is *offered*. The server decides what happens: a
 * hidden button is a courtesy, and every route is enforced regardless of what this believes.
 */
export function SignageDashboard(props: { readonly context: ModuleUiHostContext }): ReactElement {
  // One cache for the life of this screen: everything the panels have loaded, shared between them.
  const [cache] = useState(createResourceCache);
  return (
    <ResourceCacheContext.Provider value={cache}>
      <SignageWorkspace {...props} />
    </ResourceCacheContext.Provider>
  );
}

function SignageWorkspace({ context }: { readonly context: ModuleUiHostContext }): ReactElement {
  const api = useMemo(() => createSignageApi(context.api), [context.api]);
  const cache = useContext(ResourceCacheContext);
  // Read before the resources below, so a viewer who may not see Signage at all asks for nothing.
  // A hidden screen is a usability choice; the server is what actually refuses, and making a
  // request it will certainly refuse is noise in a log rather than security.
  const mayView = context.permissions.has("signage.view");
  const settings = useResource(
    () => (mayView ? api.get<SettingsResponse>("settings") : Promise.resolve(undefined)),
    [mayView],
    mayView ? "settings" : undefined,
  );
  const groups = useResource(
    () =>
      mayView
        ? api.get<{ groups: readonly ChannelGroupView[] }>("channel-groups")
        : Promise.resolve(undefined),
    [mayView],
    mayView ? "channel-groups" : undefined,
  );
  const navigation = context.navigation;
  const location = useModuleLocation(navigation);
  const { page, canonicalPath } = resolveSignagePage(location);
  useCanonicalRoute(navigation, location, canonicalPath);
  const [groupId, setGroupId] = useState<string | undefined>(undefined);

  const mayManageAssets = context.permissions.has("signage.assets.manage");
  const mayManageTimelines = context.permissions.has("signage.timelines.manage");
  const mayControl = context.permissions.has("signage.playback.control");
  const mayManageDisplays = context.permissions.has("signage.displays.manage");

  if (!mayView) {
    return (
      <SignageRoot>
        <EmptyState
          description="Ask an administrator to give you access to Signage."
          title="No access to Signage"
        />
      </SignageRoot>
    );
  }

  const selectedGroupId =
    groupId ?? (groups.state.status === "ready" ? groups.state.value?.groups[0]?.id : undefined);
  const selectedGroup =
    groups.state.status === "ready"
      ? groups.state.value?.groups.find((candidate) => candidate.id === selectedGroupId)
      : undefined;

  const heading = PAGE_HEADINGS[page];

  function renderPage(current: SignagePageId, loaded: SettingsResponse): ReactElement {
    switch (current) {
      case "timelines":
        return (
          <TimelinesPanel
            {...(selectedGroup
              ? {
                  activeGroupName: selectedGroup.name,
                  activeTimelineId: selectedGroup.playback.activeTimelineId,
                }
              : {})}
            api={api}
            canManage={mayManageTimelines}
            onActivate={
              mayControl && selectedGroupId !== undefined
                ? async (timelineId) => {
                    try {
                      await api.send("POST", `playback/${selectedGroupId}/activate`, {
                        timelineId,
                        when: "now",
                      });
                    } catch (error) {
                      // Without an answer it may play already: the list says what does.
                      groups.reload();
                      throw error;
                    }
                    // Playback opens on what is now true, not on the
                    // timeline it was showing before.
                    cache?.write(
                      `playback/${selectedGroupId}`,
                      await api.get(`playback/${selectedGroupId}`),
                    );
                    groups.reload();
                    navigation?.navigate("");
                  }
                : undefined
            }
            settings={loaded}
          />
        );
      case "images":
        return <ImagesPanel api={api} canManage={mayManageAssets} settings={loaded} />;
      case "displays":
        return (
          <DisplaysPanel
            api={api}
            canManage={mayManageDisplays}
            context={context}
            onGroupsChanged={() => {
              setGroupId(undefined);
              groups.reload();
            }}
            settings={loaded}
          />
        );
      case "playback":
        return (
          <PlaybackPanel
            api={api}
            canControl={mayControl}
            context={context}
            groupId={selectedGroupId}
            onGroupChange={setGroupId}
            settings={loaded}
          />
        );
    }
  }

  return (
    <SignageRoot>
      <AnnounceProvider>
        {/* The container is what the layout responds to, not the window: the Dashboard's sidebar,
            collapsed or open, decides how much room this page really has. */}
        <div className="signage-page" data-page={page} data-testid="signage-page">
          <PageHeader description={heading.description} eyebrow="Signage" title={heading.title} />
          {renderLoadable(
            settings.state,
            (loaded) =>
              loaded === undefined ? undefined : (
                <div className="signage-workspace">{renderPage(page, loaded)}</div>
              ),
            {
              label: "Loading Signage…",
              onRetry: settings.reload,
              placeholder: <PagePlaceholder />,
            },
          )}
        </div>
      </AnnounceProvider>
    </SignageRoot>
  );
}

/**
 * The one root everything Signage draws sits under, toasts and dialogs included.
 *
 * The module's isolated root inherits nothing from the Dashboard's page, whose own text is the
 * browser default (Times New Roman), and the shared elements do not set a typeface of their own: they
 * inherit it. `.ek-root` is the shared package's rule that gives a tree its typeface, colour, size and
 * line height from the design tokens. Before this wrapper only `.signage-page` carried a font, so the
 * toast region (a sibling of it) fell back to the browser's serif.
 */
function SignageRoot({ children }: { readonly children: ReactNode }): ReactElement {
  return (
    <>
      <EkklesiaUiStyles />
      <div className="ek-root signage-root">{children}</div>
    </>
  );
}

/** The shape of a page while its first request is in flight, so the heading stays put and the
 * content below it does not appear from nothing. */
function PagePlaceholder(): ReactElement {
  return (
    <SkeletonGroup className="signage-workspace signage-placeholder" label="Loading Signage…">
      <Skeleton height="14rem" shape="block" />
      <Skeleton height="10rem" shape="block" />
    </SkeletonGroup>
  );
}
