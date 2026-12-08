# 0009: A release is one workflow, and the version lives only in the release commit

- Status: Accepted (in part superseded by [0016](0016-github-native-releases-with-a-signed-release-authorization.md): its Gitea calls, the shared release token, and decision 6's two jobs)
- Date: 2026-11-11
- Related: Ekklesia [ADR 0070](https://github.com/ZayinSoftware/Ekklesia) (one-workflow releases),
  [ADR 0071](https://github.com/ZayinSoftware/Ekklesia) (a release proves the CI run of the commit it
  releases), [ADR 0049](https://github.com/ZayinSoftware/Ekklesia) (Module Package),
  [ADR 0055](https://github.com/ZayinSoftware/Ekklesia) (corresponding source)

> **Update — see [ADR 0010](0010-versions-come-from-releases-not-main.md).** Released versions come
> from release tags and published releases. `main` states `0.0.0-development`, not the last release,
> which supersedes "`main` keeps the last released version" below; nothing is changed after a release.

## Context

Until 0.2.0, a Signage release took a pull request that set the new version in `package.json`,
`ekklesia.module.json`, and the five places in the source and tests that repeated it, and then the
**Publish Signage Release** workflow, which refused unless `main` already stated the requested version
and tagged whatever `main` was. Releasing was two reviewed steps for one decision, and starting the
second without the first left a state the workflow could not finish: for 0.3.0, a release and tag were
created in Gitea at a `main` commit whose files still say 0.2.0, and the publish run refused.

Ekklesia had the same problem and solved it with one workflow (platform ADR 0070). Signage's release is
smaller (one Module Package and its corresponding source, no package registry), but has the same
needs: the maintainer chooses a version; everything else, including the version edit, must happen in
one place, proven before anything is published, and safe to run again.

## Decision

1. **One workflow, Release Signage, makes a release.** It is started by hand, on `main`, by a login
   listed in `.gitea/release-maintainers.txt`, with a version, optional title and notes, a pre-release
   flag, and a dry run. There is no version-bump pull request and no manual tag.
2. **The version lives only in the release commit.** The release commit is `main`'s tip plus the
   version edit and nothing else, authored by the workflow. It is pushed as `release/v<version>` and
   tagged `v<version>`; `main` keeps the last released version. The edit touches exactly
   `package.json`, `ekklesia.module.json`, and `src/shared/version.ts`, whose `SIGNAGE_VERSION` every
   other part of Signage reads, so no other file carries the version.
3. **The version is the next patch, minor, or major** after the highest version that exists in any
   tag, release, or `main`. A version that exists is never reused, and a tag is never moved.
4. **The release commit is what is proven.** The version-consistency check, the CI gate, the package
   build, its install into Ekklesia, and the corresponding source all run on the release commit. The
   package names that commit as its source revision, and its manifest must be that commit's exactly.
5. **The version never changes Ekklesia compatibility.** `compatibility` is part of what `main`
   reviewed and tested; a release cannot edit it.
6. **Publishing is staged and resumable**, as in Ekklesia: a read-only `prepare` job, then a `publish`
   job that first records everything reversibly (the branch, a draft release with every file) and only
   then tags and publishes. Nothing is deleted, moved, or replaced; a failed release is finished by
   running it again with the same version.

## Consequences

- `main`'s version files state the last version released *from `main` by hand*, 0.2.0, until a
  reviewed change moves them; they are not the latest release. Tests and code never assume they are:
  they read `SIGNAGE_VERSION` or `package.json`.
- A tag or release made by hand is refused, not adopted. `docs/releasing.md` says how a maintainer
  clears one that was never a working release.
- Releases are Python (`ci/release.py`, `ci/release_version.py`) with no dependency, so the plan runs
  before anything is installed. They are tested offline against a bare repository and a fake Gitea
  (`ci/test_release.py`); the real package is proven by every release's own gate, and a dry run
  rehearses all of it.
- Older lines receive no release: the version always follows the highest that exists.
