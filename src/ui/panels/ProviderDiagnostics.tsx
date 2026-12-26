import type { ModuleUiHostContext } from "@ekklesia/module-ui-sdk";
import { Badge, EmptyState } from "@ekklesia/ui";
import { type ReactElement, useState } from "react";
import type { SignageApi } from "../api.js";
import { useResource } from "../hooks.js";
import type { ProviderHealth, SettingsResponse } from "../types.js";
import { formatInstant, providerLabel, RowsPlaceholder, renderLoadable } from "./shared.js";

const SLIDE_RENDERER_CAPABILITY = "signage.slide-renderer";

/**
 * Where timeline content comes from, kept out of the way: a closed "Diagnostics" section at the foot
 * of the Displays page rather than a page of its own.
 *
 * Signage has one built-in provider, so most people never need this and the sidebar does not offer
 * it. It stays one click away for the person who is asked "is the content source healthy?", and the
 * provider contract, registry and health reporting are all still here for the day another module
 * contributes content.
 *
 * A registration is a **running fact**: a provider that was uninstalled or disabled simply is not
 * here, and there is no stored row claiming otherwise. Everything shown is either the provider's own
 * declared identity or a count Signage kept — never a provider's exception, message, or payload.
 *
 * Renderer availability is checked here rather than on the server because the server genuinely
 * cannot know it: whether the platform published a module's contribution is a fact the *host* holds,
 * and `context.contributions` is where it is legible. A provider whose renderer was not published —
 * because the module is missing, disabled, or outside Signage's compatible range — is reported as
 * exactly that, which is the difference between "this is broken" and "this needs an update".
 */
export function ProviderDiagnostics({
  api,
  context,
  settings,
}: {
  readonly api: SignageApi;
  readonly context: ModuleUiHostContext;
  readonly settings: SettingsResponse;
}): ReactElement {
  // Nothing is requested until someone opens the section.
  const [open, setOpen] = useState(false);
  return (
    <details
      className="signage-advanced signage-diagnostics"
      data-testid="signage-diagnostics"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>Diagnostics: content sources</summary>
      {open ? <ProviderHealthList api={api} context={context} settings={settings} /> : undefined}
    </details>
  );
}

function ProviderHealthList({
  api,
  context,
  settings,
}: {
  readonly api: SignageApi;
  readonly context: ModuleUiHostContext;
  readonly settings: SettingsResponse;
}): ReactElement {
  const providers = useResource(
    () => api.get<{ providers: readonly ProviderHealth[] }>("providers"),
    [],
    "providers",
  );
  const published = new Set(
    context.contributions.list(SLIDE_RENDERER_CAPABILITY).map((contribution) => contribution.id),
  );

  return (
    <div className="signage-diagnostics__body">
      <p className="signage-muted">
        {`Content sources that are running now. A timeline can only use content from a source listed here. Slide contract ${settings.rendererInputVersion}.`}
      </p>
      {renderLoadable(
        providers.state,
        (value) =>
          value.providers.length === 0 ? (
            <EmptyState
              description="Signage works on its own with your uploaded images. Install a content module to add more kinds of slides."
              title="No content providers running"
            />
          ) : (
            <ul aria-label="Provider health" className="signage-provider-list">
              {value.providers.map((provider) => {
                const rendererPublished = published.has(provider.renderer.contributionId);
                const isNative = provider.renderer.contributionId === "signage.native-image";
                return (
                  <li className="signage-provider" key={provider.providerId}>
                    <div className="signage-provider__identity">
                      <span className="signage-provider__id">
                        {providerLabel(provider.providerId, value.providers)}
                      </span>
                      <span className="signage-provider__version">{`Version ${provider.providerVersion} · contract ${provider.contractVersion}`}</span>
                    </div>
                    <dl className="signage-provider__facts">
                      <div>
                        <dt>Health</dt>
                        <dd>
                          {provider.consecutiveFailures === 0 ? (
                            <Badge tone="success">Healthy</Badge>
                          ) : (
                            <Badge tone="danger">
                              {`${provider.consecutiveFailures} failures · ${provider.lastFailureCode ?? "unknown"}`}
                            </Badge>
                          )}
                        </dd>
                      </div>
                      <div>
                        <dt>Slide display</dt>
                        <dd>
                          {isNative ? (
                            <Badge tone="info">Built in</Badge>
                          ) : rendererPublished ? (
                            <Badge tone="success">{provider.renderer.contributionId}</Badge>
                          ) : (
                            <Badge tone="warning">Renderer not published</Badge>
                          )}
                        </dd>
                      </div>
                      <div>
                        <dt>Last success</dt>
                        <dd>{formatInstant(provider.lastSuccessAt, settings.timezone)}</dd>
                      </div>
                    </dl>
                    {isNative || rendererPublished ? undefined : (
                      <p className="signage-muted signage-provider__hint">
                        Its module is missing, disabled, or too old for this version of Signage, so
                        its slides cannot be drawn on a screen until it is fixed.
                      </p>
                    )}
                  </li>
                );
              })}
            </ul>
          ),
        {
          label: "Loading providers…",
          onRetry: providers.reload,
          placeholder: <RowsPlaceholder label="Loading providers…" rows={2} />,
        },
      )}
    </div>
  );
}
