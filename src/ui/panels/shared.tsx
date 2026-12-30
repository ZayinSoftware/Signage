import {
  Badge,
  Button,
  ErrorState,
  Field,
  InlineNotice,
  LoadingState,
  SelectMenu,
  type SelectMenuOption,
  Skeleton,
  SkeletonGroup,
} from "@ekklesia/ui";
import { type ReactElement, type ReactNode, useEffect, useRef, useState } from "react";
import { mayHaveBeenDone, type SignageApiFailure } from "../api.js";
import type { Loadable } from "../hooks.js";
import type { ProviderHealth } from "../types.js";

/**
 * The one place a panel's loading, failure, and ready states are turned into elements.
 *
 * Every panel uses it, so a screen that cannot load looks the same wherever it happens — and the
 * failure text is always Signage's own sanitized message, never a caught exception.
 */
export function renderLoadable<Value>(
  state: Loadable<Value>,
  render: (value: Value) => ReactNode,
  options: {
    readonly label: string;
    readonly onRetry?: () => void;
    /** What holds the place of the content while it loads. A shape close to the finished content
     * keeps the page from growing under the operator's eyes; the plain spinner is the fallback. */
    readonly placeholder?: ReactNode;
  },
): ReactNode {
  if (state.status === "loading") {
    return options.placeholder ?? <LoadingState label={options.label} />;
  }
  if (state.status === "failed") {
    return (
      <ErrorState
        action={
          options.onRetry === undefined ? undefined : (
            <Button onClick={options.onRetry} variant="secondary">
              Try again
            </Button>
          )
        }
        description={describeFailure(state.failure)}
        title="Signage could not load this"
      />
    );
  }
  return (
    <>
      {render(state.value)}
      {/* Below, so that no button moves away under someone's finger. */}
      {state.outdated === true ? (
        <InlineNotice className="signage-outdated" tone="warning">
          Signage couldn’t read this again, so it may be out of date.
        </InlineNotice>
      ) : undefined}
    </>
  );
}

/** Skeleton rows for a list that is still loading: the same height and rhythm as the rows that
 * replace them, so the page below does not jump when they arrive. */
export function RowsPlaceholder({
  label,
  rows = 3,
}: {
  readonly label: string;
  readonly rows?: number;
}): ReactElement {
  return (
    <SkeletonGroup className="signage-placeholder" label={label}>
      {Array.from({ length: rows }, (_, index) => (
        <Skeleton height="3.5rem" key={`row-${String(index)}`} shape="block" />
      ))}
    </SkeletonGroup>
  );
}

/**
 * What an operator is told when a request fails.
 *
 * The server's messages are short, fixed, and safe, but they speak in the vocabulary of the API ("The
 * request conflicts with the current state"). The few refusals an operator can actually cause get a
 * sentence about what to do; everything else keeps the server's own words, and an unreachable server
 * says so rather than blaming the request.
 */
export function describeFailure(failure: SignageApiFailure): string {
  if (failure.status === 0) {
    return "Signage could not be reached. Check your connection and try again.";
  }
  if (failure.code === "SIGNAGE_CONFLICT") {
    switch (failure.detail?.reason) {
      case "last-group":
        return "Signage always keeps at least one channel group, so this one cannot be deleted. Create another group first.";
      case "folder-name-taken":
        return "There is already a folder with that name. Choose a different one.";
      case "no-channel-group":
        return "There is no channel group yet. Create one on the Displays page first.";
      default:
        if (typeof failure.detail?.maxFolders === "number") {
          return `You can have at most ${failure.detail.maxFolders} folders. Delete one you no longer use first.`;
        }
        if (typeof failure.detail?.maxSlots === "number") {
          return `A timeline can hold at most ${failure.detail.maxSlots} slides. Remove some before adding more.`;
        }
        return "That can't be done right now because something changed. Reload the page and try again.";
    }
  }
  if (failure.code === "SIGNAGE_NOT_FOUND") {
    return "This item no longer exists. It may have been deleted by someone else.";
  }
  if (failure.code === "SIGNAGE_ASSET_IN_USE") {
    return "This image is used by a timeline or is being held on screen. Remove it from there first, then delete it.";
  }
  if (failure.code === "SIGNAGE_STORAGE_UNAVAILABLE") {
    return "Storage is not available right now. Try again in a moment.";
  }
  if (failure.code === "SIGNAGE_INVALID_REQUEST") {
    return "That wasn't accepted. Check what you entered and try again.";
  }
  return failure.message;
}

/** What an operator is told when something they did failed. Unless it was refused, it may have been
 * done. */
export function describeUnsaved(failure: SignageApiFailure): string {
  if (!mayHaveBeenDone(failure)) {
    return describeFailure(failure);
  }
  const reason =
    failure.code === "SIGNAGE_STORAGE_UNAVAILABLE" ? "Storage is not available right now. " : "";
  return `${reason}This may already be saved. Check before you try again.`;
}

/**
 * A labelled choice from a short list: the shared, themed, keyboard-operable select menu, never the
 * browser's own dropdown (whose square corners, system font and popup ignore the design system).
 */
export function SelectField<Value extends string>({
  className,
  disabled,
  hint,
  label,
  onChange,
  options,
  value,
}: {
  readonly className?: string;
  readonly disabled?: boolean;
  readonly hint?: ReactNode;
  readonly label: ReactNode;
  readonly onChange: (value: Value) => void;
  readonly options: readonly SelectMenuOption<Value>[];
  readonly value: Value;
}): ReactElement {
  return (
    <Field {...(className === undefined ? {} : { className })} hint={hint} label={label}>
      {(control) => (
        <SelectMenu
          {...control}
          disabled={disabled}
          onChange={onChange}
          options={options}
          value={value}
        />
      )}
    </Field>
  );
}

/** The friendly name of a content provider. Signage's own images are not "signage.native-images" to
 * the people who use them; another module's provider has the name it gives. One that gives none, or is
 * not running now, is known only by its id. */
export function providerLabel(providerId: string, providers: readonly ProviderHealth[]): string {
  if (providerId === NATIVE_PROVIDER_ID) {
    return "Signage images";
  }
  const provider = providers.find((candidate) => candidate.providerId === providerId);
  return provider?.displayName ?? providerId;
}

export const NATIVE_PROVIDER_ID = "signage.native-images";

/** A save that was refused or got no answer, shown where the operator was working. The server's own
 * sanitized message and nothing else: no status line, no URL, no request detail. */
export function FailureNote({ failure }: { readonly failure: SignageApiFailure | undefined }) {
  if (!failure) {
    return undefined;
  }
  return (
    <InlineNotice
      className="signage-failure"
      tone={mayHaveBeenDone(failure) ? "warning" : "danger"}
    >
      {describeUnsaved(failure)}
    </InlineNotice>
  );
}

export function formatDuration(milliseconds: number): string {
  const seconds = milliseconds / 1000;
  return seconds % 1 === 0 ? `${seconds}s` : `${seconds.toFixed(1)}s`;
}

export function formatInstant(value: string | number | null, timezone: string): string {
  if (value === null) {
    return "—";
  }
  const date = typeof value === "number" ? new Date(value) : new Date(value);
  if (Number.isNaN(date.getTime())) {
    return "—";
  }
  // Always in the installation's own zone, and always labelled with it. A church reading "9:00"
  // needs to know which nine o'clock, and a browser's local zone is not the answer.
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: timezone,
  }).format(date);
}

/** The transport in the words an operator uses, not the state machine's. */
export function describeTransport(transport: string, hasTimeline: boolean): string {
  switch (transport) {
    case "playing":
      return "Playing";
    case "paused":
      return "Paused";
    case "static":
      return "Holding one image";
    default:
      return hasTimeline ? "Stopped" : "Nothing playing";
  }
}

/** When a timeline may be chosen to play, in the installation's own time zone. */
export function describeEligibility(
  eligibleFrom: string | number | null,
  eligibleUntil: string | number | null,
  timezone: string,
): string {
  if (eligibleFrom === null && eligibleUntil === null) {
    return "Always available";
  }
  if (eligibleFrom !== null && eligibleUntil !== null) {
    return `Available ${formatInstant(eligibleFrom, timezone)} to ${formatInstant(eligibleUntil, timezone)}`;
  }
  return eligibleFrom === null
    ? `Available until ${formatInstant(eligibleUntil, timezone)}`
    : `Available from ${formatInstant(eligibleFrom, timezone)}`;
}

/** A calendar date in the installation's own zone: a picture's age needs the day, not the minute. */
export function formatDate(value: string | number | null, timezone: string): string {
  if (value === null) {
    return "—";
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return "—";
  }
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeZone: timezone }).format(
    date,
  );
}

export function formatSince(atMs: number | null, nowMs: number): string {
  if (atMs === null) {
    return "never";
  }
  const seconds = Math.max(0, Math.round((nowMs - atMs) / 1000));
  if (seconds < 60) {
    return `${seconds}s ago`;
  }
  const minutes = Math.round(seconds / 60);
  return minutes < 60 ? `${minutes}m ago` : `${Math.round(minutes / 60)}h ago`;
}

export function OnlineBadge({ online }: { readonly online: boolean }): ReactElement {
  return <Badge tone={online ? "success" : "danger"}>{online ? "Online" : "Offline"}</Badge>;
}

/** How long an armed destructive button waits for its second press before standing down. */
export const CONFIRM_RESET_MS = 6000;

/**
 * A moderate destructive action, confirmed in place (DESIGN §21.3) — never with a browser dialog.
 *
 * The first press arms it: the button says plainly what will happen and a Cancel appears beside it.
 * A second, deliberate press performs the action. Walking away, pressing Cancel, or Escape disarms
 * it, so an armed button can never be left waiting for an accidental click.
 */
export function ConfirmButton({
  label,
  confirmLabel,
  disabled,
  onConfirm,
  testId,
}: {
  readonly label: string;
  /** What the second press does, in words: "Delete this image", not "Are you sure?". */
  readonly confirmLabel: string;
  readonly disabled?: boolean;
  readonly onConfirm: () => void;
  readonly testId?: string;
}): ReactElement {
  const [armed, setArmed] = useState(false);
  const opener = useRef<HTMLButtonElement | null>(null);
  // Standing down by Cancel or Escape (not by walking away, and not by confirming) returns focus to the
  // button that was pressed, so a keyboard user is not dropped onto the page's start.
  const returnFocus = useRef(false);
  const standDown = (): void => {
    returnFocus.current = true;
    setArmed(false);
  };
  useEffect(() => {
    if (!armed && returnFocus.current) {
      returnFocus.current = false;
      opener.current?.focus();
    }
  }, [armed]);
  useEffect(() => {
    if (!armed) {
      return;
    }
    const timer = setTimeout(() => setArmed(false), CONFIRM_RESET_MS);
    return () => clearTimeout(timer);
  }, [armed]);

  if (!armed) {
    return (
      <Button
        data-testid={testId}
        disabled={disabled}
        onClick={() => setArmed(true)}
        ref={opener}
        variant="danger"
      >
        {label}
      </Button>
    );
  }
  return (
    <fieldset
      className="signage-confirm-inline"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          standDown();
        }
      }}
    >
      <Button
        autoFocus
        data-testid={testId === undefined ? undefined : `${testId}-confirm`}
        disabled={disabled}
        onClick={() => {
          setArmed(false);
          onConfirm();
        }}
        variant="danger"
      >
        {confirmLabel}
      </Button>
      <Button
        data-testid={testId === undefined ? undefined : `${testId}-cancel`}
        onClick={standDown}
        variant="quiet"
      >
        Cancel
      </Button>
    </fieldset>
  );
}
