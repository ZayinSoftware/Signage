import type { ModuleHttpRouteRegistrar, ModuleRouteHandlerContext } from "@ekklesia/module-sdk";
import { SignageError, signageBoundary } from "../errors.js";
import type { SignageProviderRegistry } from "../providers/registry.js";
import { readSignageSettings } from "../settings.js";

/** A provider id is another module's opaque identifier, and arrives here as a decoded path value —
 * which is untrusted input whatever the declared path grammar was. Validated against Signage's own
 * bound before any lookup. */
const PROVIDER_ID = /^[\w][\w.:-]{0,199}$/u;

function requireProviderId(context: ModuleRouteHandlerContext): string {
  const value = context.params.providerId;
  if (value === undefined || !PROVIDER_ID.test(value)) {
    throw new SignageError("SIGNAGE_INVALID_REQUEST", { parameter: "providerId" });
  }
  return value;
}

/**
 * Provider health and discovery.
 *
 * Everything these routes return is either a provider's own declared identity or a count Signage
 * itself kept. A provider's exception, message, stack, or payload never appears — which is what
 * makes "an incompatible provider is clearly reported in management" true without also making a
 * provider's internals an operator-visible surface.
 */
export function registerProviderRoutes(
  http: ModuleHttpRouteRegistrar,
  registry: () => SignageProviderRegistry,
): void {
  http.route({
    method: "GET",
    path: "/providers",
    permission: "signage.view",
    maxBodyBytes: 0,
    handler() {
      return signageBoundary(() =>
        Promise.resolve(
          Response.json({
            // Only what is actually registered right now. A registration is a running fact, not a
            // stored one, so a provider that was uninstalled leaves nothing behind claiming it
            // exists.
            providers: registry().health(),
          }),
        ),
      );
    },
  });

  http.route({
    method: "GET",
    path: "/providers/:providerId/sources",
    permission: "signage.view",
    maxBodyBytes: 0,
    handler(_request, context) {
      return signageBoundary(async () => {
        const providerId = requireProviderId(context);
        const settings = readSignageSettings(context.config);
        // A provider that is not registered, is failing, or answers with something unusable yields
        // an empty list rather than an error: the editor should say "no sources right now", not
        // break, and provider health already reports why.
        const sources = await registry().listSources(providerId, {
          at: new Date().toISOString(),
          timezone: settings.timezone,
        });
        return Response.json({ providerId, sources });
      });
    },
  });

  http.route({
    method: "GET",
    path: "/providers/:providerId/items",
    permission: "signage.view",
    maxBodyBytes: 0,
    handler(request, context) {
      return signageBoundary(async () => {
        const providerId = requireProviderId(context);
        const settings = readSignageSettings(context.config);
        const sourceId = new URL(request.url).searchParams.get("sourceId");
        const items = await registry().listItems(providerId, {
          at: new Date().toISOString(),
          timezone: settings.timezone,
          ...(sourceId === null ? {} : { sourceId }),
        });
        return Response.json({ items, providerId });
      });
    },
  });
}
