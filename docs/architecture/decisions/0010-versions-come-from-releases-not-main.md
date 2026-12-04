# 0010: Released versions come from release tags and published releases; main states 0.0.0-development

- Status: Accepted
- Date: 2026-11-11
- Supersedes, in part: [0009](0009-one-workflow-releases.md): "`main` keeps the last released version"
  (decision 2) and its consequence that `main`'s version files state the last version released by
  hand. Everything else in 0009 stands.
- Related: Ekklesia ADR 0082 (the same decision for the platform); issue #37

## Context

`main` was left stating whatever version a reviewed pull request last set: Signage v0.3.0 was published
while `main` said 0.2.0, then a correction set it to 0.3.0. Keeping `main` equal to the latest release
would need a change after every release, which is always one merge behind and is exactly the manual
version step the release workflow exists to remove. Release tags are on release commits, which are not
in `main`'s history, so `git describe` cannot recover the version either.

Nothing compares Signage's own version against a range: Ekklesia checks Signage's
`compatibility.platform` and `compatibility.moduleSdk` against Ekklesia's versions, and requires only
that Signage's package, manifest, and runtime state the same valid version.

## Decision

1. **Released versions come from release tags and published releases.** The release workflow reads the
   latest release from them, never from `main`'s files.
2. **`main` states `0.0.0-development`** in `package.json`, `ekklesia.module.json`, and
   `SIGNAGE_VERSION`: valid SemVer that names no release. It never changes.
3. **The release workflow injects the exact version** into the release commit only, and finishes
   without writing to `main` or opening a pull request. A `main` that states anything but
   `0.0.0-development` is refused, so a release version can never be committed there by mistake.
4. **A development build identifies itself** as `0.0.0-development` everywhere Signage reports a
   version, and its Module Package records its Git revision as its source revision.

## Consequences

- No version change follows a release, and `main`'s version files never change.
- Ekklesia shows a development package of Signage as `0.0.0-development`, never as a release.
- CI's integration tests the development package as it is; the release gate tests the release
  commit's package at its exact version.
