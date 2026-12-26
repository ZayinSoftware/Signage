import type { ModuleHttpRouteRegistrar, ModuleRouteHandlerContext } from "@ekklesia/module-sdk";
import { describe, expect, it } from "vitest";
import type { SignagePlaybackService } from "../src/server/playback/service.js";
import { registerPlaybackRoutes } from "../src/server/routes/playback.js";
import { createFakeAbiExecutor } from "./support/abi-executor.js";

const GROUP = "00000000-0000-4000-8000-000000000001";
const SELECTION = "00000000-0000-4000-8000-000000000101";

/** One stored slide from another module, as the platform's database hands it back. */
const ROW = {
  available_until: null,
  deadline_at: null,
  duration_ms: 7000,
  group_id: GROUP,
  id: SELECTION,
  item_id: "7d1f0c52",
  item_label: "Bake sale",
  item_revision: "1",
  pictures: '[{"key":"poster","revision":"sha-1","width":1200,"height":630}]',
  presentation: null,
  provider_id: "announcements",
  renderer_contribution_id: "announcements.slide",
  renderer_contribution_version: "1.0.0",
  resolved_at: "2026-10-08 12:34:56.789+00",
  revision: 1,
  selection_scope: null,
  sequence: "1",
  slot_id: null,
  stale: false,
  started_at: "2026-10-08 12:34:56.789+00",
  timeline_id: null,
  withdrawn: false,
};

type Route = Parameters<ModuleHttpRouteRegistrar["route"]>[0];

describe("What the Playback page is told", () => {
  it("names the slide showing now and the ones before it, and carries none of their content", async () => {
    const routes: Route[] = [];
    const http = { route: (route: Route) => routes.push(route) };
    const service = { snapshot: async () => ({ currentSelectionId: SELECTION }) };
    registerPlaybackRoutes(
      http as unknown as ModuleHttpRouteRegistrar,
      () => service as unknown as SignagePlaybackService,
    );
    const route = routes.find(
      ({ method, path }) => method === "GET" && path === "/playback/:groupId",
    );
    const { executor } = createFakeAbiExecutor(({ summary }) =>
      summary === "select signage_selections" ? [ROW] : [],
    );

    const response = await route?.handler(new Request("https://api.example.test/"), {
      params: { groupId: GROUP },
      services: { database: executor },
    } as unknown as ModuleRouteHandlerContext);
    const body = (await response?.json()) as { current: unknown; history: unknown };

    expect(body.current).toMatchObject({ itemId: "7d1f0c52", itemLabel: "Bake sale" });
    expect(body.history).toEqual([expect.objectContaining({ itemLabel: "Bake sale" })]);
    expect(JSON.stringify(body)).not.toContain("poster");
  });
});
