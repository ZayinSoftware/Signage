/**
 * Signage's own release version: what its server runtime, its management UI, and its display artifact
 * declare to the platform, which refuses a module whose runtime and manifest disagree. One constant, so
 * the three can never drift.
 *
 * On `main` it is `0.0.0-development` (ADR 0010): a development build never claims a release. The
 * release workflow (`ci/release.py`, `docs/releasing.md`) sets the version being released here, in
 * `package.json`, and in `ekklesia.module.json`, in the release commit only, which it tags. Never edit it
 * by hand.
 */
export const SIGNAGE_VERSION = "0.0.0-development";
