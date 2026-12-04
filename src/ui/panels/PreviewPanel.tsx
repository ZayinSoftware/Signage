import type { ModuleUiHostContext } from "@ekklesia/module-ui-sdk";
import { EmptyState, Panel } from "@ekklesia/ui";
import { type ReactElement, useEffect, useRef } from "react";
import { SignageSlate } from "../../browser/slate.js";
import { createMemoryMediaCache, createMemoryStore } from "../../browser/storage.js";
import { createDisplayController, type DisplayChannelStateView } from "../../display/controller.js";
import type { SignageApi } from "../api.js";

/**
 * The live preview.
 *
 * It mounts **the display controller itself** — the same scene stage, the same native-image
 * presentation resolver, the same transition, the same renderer host — against the same channel
 * state a wall reads. A preview that reimplemented any of that would drift from what the room
 * actually sees, which makes it worse than no preview at all.
 *
 * It differs from a display in exactly two ways, both of them `telemetry: false`: it registers no
 * viewer, so it never appears in the display roster, and it sends no heartbeat, so it never reports
 * health for a screen that does not exist. It drives its own refresh instead of subscribing.
 */
export function PreviewPanel(props: {
  readonly api: SignageApi;
  readonly channelId: string | undefined;
  readonly loading?: boolean;
  readonly context: ModuleUiHostContext;
  readonly refreshMs?: number;
}): ReactElement {
  return (
    <Panel
      description="Exactly what a display on this channel is showing, rendered by the display's own code."
      title="Live preview"
    >
      <LivePreview {...props} />
    </Panel>
  );
}

/** The preview itself — the frame and the display's own renderer in it — without a panel around it, so
 * a dialog can show one screen's preview as readily as the Playback page shows the group's. */
export function LivePreview({
  api,
  channelId,
  context,
  loading = false,
  refreshMs = 2000,
}: {
  readonly api: SignageApi;
  readonly channelId: string | undefined;
  /** The channel is not known yet. The frame's place is held, so the panel does not grow later. */
  readonly loading?: boolean;
  readonly context: ModuleUiHostContext;
  readonly refreshMs?: number;
}): ReactElement {
  const stageRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const root = stageRef.current;
    if (!root || channelId === undefined) {
      return;
    }
    let stopped = false;
    // The display's own rendering code, but nothing it keeps: a management browser is not a wall,
    // so it persists no snapshot and caches no image bytes, and never restores one channel's last
    // frame into another channel's preview.
    const controller = createDisplayController({
      context,
      media: createMemoryMediaCache(),
      root,
      store: createMemoryStore(),
      telemetry: false,
    });
    let handle: ReturnType<typeof setTimeout> | undefined;

    async function pump(): Promise<void> {
      if (stopped) {
        return;
      }
      try {
        const state = await api.get<DisplayChannelStateView>(`channels/${channelId}/display-state`);
        if (!stopped) {
          await controller.apply(state);
        }
      } catch {
        // A preview that cannot reach the server simply keeps its last frame, exactly as a wall
        // does. Nothing about a failed poll belongs in the operator's face.
      }
      if (!stopped) {
        handle = setTimeout(() => void pump(), refreshMs);
      }
    }

    void controller.start().then(() => pump());

    return () => {
      stopped = true;
      if (handle !== undefined) {
        clearTimeout(handle);
      }
      void controller.stop();
    };
  }, [api, channelId, context, refreshMs]);

  if (channelId === undefined) {
    return loading ? (
      <div className="signage-preview__frame signage-preview__frame--loading" />
    ) : (
      <EmptyState title="No channel to preview" />
    );
  }
  return (
    <div className="signage-preview">
      <div
        aria-label="Live preview of what the screen shows"
        className="signage-preview__frame"
        role="img"
      >
        <div className="signage-stage" data-testid="signage-preview-stage" ref={stageRef}>
          <div className="signage-slate-host">
            <SignageSlate />
          </div>
          <div aria-hidden="true" className="signage-blackout" />
        </div>
      </div>
    </div>
  );
}
