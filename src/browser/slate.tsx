import type { ReactElement } from "react";

/**
 * The built-in slate a Signage display shows when it has nothing it can honestly render: no timeline
 * content, and no cached good frame to keep.
 *
 * It is deliberately unmistakable and deliberately uninformative. Restrained broadcast-style bars
 * and four words tell anyone in the room that the screen is working and the content is not — while
 * showing no exception, URL, provider payload, credential, database detail, or internal identifier.
 * Full error detail belongs only in Signage's sanitized management telemetry, where an operator who
 * is already authorized can read it.
 *
 * Nothing here animates. A lobby television showing a flashing diagnostic for an hour is worse than
 * one showing a still frame, and an unattended screen is exactly the case this exists for.
 *
 * A deliberate blackout is **not** this: that renders pure black, and never reaches here.
 */
export function SignageSlate(): ReactElement {
  return (
    <section aria-live="polite" className="signage-slate" data-testid="signage-slate">
      <div aria-hidden="true" className="signage-slate__bars">
        <span className="signage-slate__bar signage-slate__bar--one" />
        <span className="signage-slate__bar signage-slate__bar--two" />
        <span className="signage-slate__bar signage-slate__bar--three" />
        <span className="signage-slate__bar signage-slate__bar--four" />
        <span className="signage-slate__bar signage-slate__bar--five" />
        <span className="signage-slate__bar signage-slate__bar--six" />
      </div>
      <p className="signage-slate__message">Content unavailable</p>
    </section>
  );
}
