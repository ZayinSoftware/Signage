# Releasing Signage

> **Publishing is not enabled yet.** Release Signage's first step refuses every run, dry runs included,
> until the maintainer enables publishing (Ekklesia ADR 0105 §3). [ADR 0016](architecture/decisions/0016-github-native-releases-with-a-signed-release-authorization.md)
> decides how Signage releases on GitHub, and lands in slices. This page describes what is implemented:
> the GitHub calls and Signage's own release App. The signed release authorization (`verify`,
> `authorize`, and `finalize` keeping and verifying it) and the maintainer's record of unfinished
> versions (`abandon`) follow, and this page grows with them.

A Signage release is made by one manually started workflow, **Release Signage**
(`.github/workflows/release.yml`), run by a listed maintainer. It sets the version, proves the result,
packages it, and records and publishes the GitHub release with its six files. There is no version-bump pull
request, nobody tags by hand, and nothing follows a release: `main` always states `0.0.0-development`,
and a released version exists only in its release commit, on `release/v<version>`, under the tag, and in
the published release. [ADR 0009](architecture/decisions/0009-one-workflow-releases.md) records the
release process, Ekklesia's own (platform ADR 0070) applied to Signage; ADR 0016 how it releases on
GitHub; [ADR 0010](architecture/decisions/0010-versions-come-from-releases-not-main.md) where versions come from.

## Make a release

1. Make sure `main` holds what you want to release, and that CI passed on its latest commit.
2. Optional, for notes longer than a line: on GitHub, **Releases → Draft a new release**, type the tag
   `v<version>` (for example `v0.3.0`) as a new tag, write the title and notes, and choose **Save
   draft**. A draft creates no tag. The workflow keeps its title and notes, unless you type notes when
   you run it.
3. **Actions → Release Signage → Run workflow**, on `main`:

   | Input | What to enter |
   | --- | --- |
   | **Version** | `MAJOR.MINOR.PATCH`, such as `0.3.1`: no `v`, no suffix |
   | **Title** | Optional. Empty: the draft's title, or `Signage v<version>` |
   | **Notes** | Optional. Empty: the draft's notes, or notes generated from the pull requests merged since the last release. Markdown; `\n` starts a new line |
   | **Pre-release** | Ticked (the default before 1.0) |
   | **Dry run** | Tick it to rehearse: everything below is checked and built, nothing is changed |

4. Approve the `record` job, then the `finalize` job, when GitHub asks: both run in the `release`
   environment, which waits for the maintainer's approval (ADR 0016 decision 2). Before approving
   `finalize`, you may look at the draft release `record` prepared.
5. When the run is green, the release is published and immutable. Read it on GitHub; edit its notes
   there if you like (editing notes changes no file and no tag). Nothing else follows: `main` is not
   changed, and no pull request is opened.

A **dry run** checks the request, makes the release commit in the runner only, runs the whole gate,
builds the package and its corresponding source, installs that package into Ekklesia, and keeps the
result as the run's own artifact. It pushes no commit, branch, or tag, and creates no release or asset.
It may be run on any branch; an actual release runs only on `main`.

## What the workflow does

```text
prepare (read-only token)                                          release environment, App token
  plan ─▶ commit ─▶ check ─▶ gate ─▶ package ─▶ Ekklesia ─▶ source ─▶ seal ══▶ record ══▶ finalize
                                                                                 ╲          ▲
                                                                                  verify ───┘
                                                                          (read-only token)
```

| Phase | What it does |
| --- | --- |
| **plan** (`ci/release.py plan`) | Refuses unless the user who started the run and the user who triggered this attempt are listed in `.github/release-maintainers.txt`, the run is on `main` (or is a dry run), the run's commit is still `main`'s tip, CI passed on it, and the version is valid and new (below). CI counts only when the GitHub Actions app ran each check `main`'s rules require for `ci.yml` on that commit (Ekklesia ADR 0108 §3). Reads the rulesets as far as its read-only token can, so one that would stop the release App is found before anything is built. Decides `fresh` or `resume`, and the notes |
| **commit** | Makes the release commit: `main`'s tip with only the version edit applied, written with Git's plumbing, authored `Signage release workflow <release@signage.invalid>`, message `chore(release): <version>`. Verifies it is exactly its parent plus that edit. Nothing is pushed: it reaches `record` as a Git bundle |
| **check** | In a checkout of the release commit: it is that commit, unmodified, and every versioned file states the version. This is the version-consistency check the old publisher ran on `main`, now run on the commit that is released |
| gate | `pnpm install --frozen-lockfile`, `pnpm lint`, `typecheck`, `test`, `ci/check-cleanup.sh`, and the release tests, on the release commit |
| package | `ci/package.sh`, once, with the release commit as the package's source revision; `pnpm validate`; `ci/release-assets.py verify-package` |
| Ekklesia | The exact package installed into the lowest Ekklesia its range admits (`ci/platform.env`) and driven in real browsers (`ci/integration.sh`) |
| source | `ekklesia-corresponding-source acquire`, `build`, `verify` |
| **seal** | The six files (`ci/release-assets.py verify`), the package naming this version and the release commit, and the manifest inside the package byte-for-byte the release commit's. Writes the [release manifest](#the-release-manifest) and `release-state.json`, and reports the release manifest's SHA-256 as the job's output |
| **record** (job) | Checks who started this attempt and that the release manifest it received is the one `prepare` sealed (by SHA-256), then, with the release App's token: re-verifies the commit against `main` (which must not have moved since `prepare`, unless the version was already recorded), refuses if a ruleset would stop the App, prepares a **draft** release, pushes `release/v<version>` and tag `v<version>` at the release commit, and uploads every missing file and the release manifest, reading each back. Hands the bytes it read back to `verify`. Nothing is published |
| **verify** (job) | Read-only: the job's own `contents: read` token, no environment and no App token ([ADR 0017](architecture/decisions/0017-verify-reads-the-draft-through-records-read-back.md)). A read-only token cannot see a draft, so it checks the draft's files as `record` read them back: exactly the files the sealed release manifest names, each once, byte for byte, with the digest GitHub lists. Then it checks again what it can prove for itself: the tag and `release/v<version>` are the release commit, which is the manifest's base with only the version edit; the read-back package names the version and that commit and carries its manifest; and Ekklesia's redistribution gate (`ekklesia-corresponding-source verify`), with the tools the tag locks, passes the read-back package, corresponding source and metadata |
| **finalize** (job) | Checks who started this attempt and the release manifest's SHA-256, then, with the release App's token: verifies everything again, publishes the release as the release manifest classifies it (GitHub's latest release only moves forward, never to a pre-release), and reads it back **without** a credential until GitHub reports it published and immutable, with every file's exact bytes |

The release files are, for version `X.Y.Z`:

```text
signage-X.Y.Z-linux-x64-glibc.tar.gz                              the Module Package
signage-X.Y.Z-linux-x64-glibc.tar.gz.sha256
signage-X.Y.Z-linux-x64-glibc-corresponding-source.tar.gz
signage-X.Y.Z-linux-x64-glibc-corresponding-source.tar.gz.sha256
signage-X.Y.Z-linux-x64-glibc.redistribution.json
signage-X.Y.Z-linux-x64-glibc.source-notice.txt
ekklesia-release-manifest.json                                    the release manifest
```

### The release manifest

`ekklesia-release-manifest.json` says what the release is, in the format Ekklesia's verifier reads on
every release it installs, Signage's included (`parseReleaseManifest` in Ekklesia's
`deploy/scripts/release-authorization.mjs`; [ADR 0016](architecture/decisions/0016-github-native-releases-with-a-signed-release-authorization.md)
decisions 4 and 6). Its name is Ekklesia's, because Ekklesia's installer looks for it by that name. It
names the repository, the version, the tag, the release branch, the release commit and its base (the
`main` commit it was made from), the run that sealed it, whether the release is a **pre-release**, the
SHA-256 and size of each of the six other files, no npm packages, and `main`'s rules and the CI evidence
the release was checked against. The release authorization will sign it.

The **pre-release classification is the manifest's**: `finalize` publishes the release as the manifest
says, whatever the draft was changed to on GitHub. `record` and `finalize` trust what `prepare` handed
on only once its release manifest has the SHA-256 `prepare` reported and every other file and the state
agree with it.

A new run of a recorded release seals its own manifest, naming its own run. While the release is a
draft, `record` replaces the earlier run's manifest only when both describe the same release: the same
version, commits, classification and files. A run that would release it differently, as a full release
instead of a pre-release for example, is refused before anything is written; run it again as the release
the draft describes.

### Which versions are allowed

The version must be the **next patch, minor, or major** after the highest released version: every
`v*` tag and every published release, never `main`'s files (which always state `0.0.0-development`).
With `v0.3.0` the highest, that is `0.3.1`, `0.4.0`, or `1.0.0`. A version that exists is never reused, a skipped
version (`0.30.0` for `0.3.0`) is refused as a likely typo, and older lines receive no release.

### The version files

The release edits exactly these, and only their version line:

| File | Line |
| --- | --- |
| `package.json` | `"version"` |
| `ekklesia.module.json` | `"version"` |
| `src/shared/version.ts` | `SIGNAGE_VERSION`, which the server runtime, the management UI, and the display artifact report |

On `main` all three state **`0.0.0-development`**: valid SemVer, so pnpm, the manifest validators,
and the packager accept it, and never a release. A development package (CI's, or one built locally) is
`signage-0.0.0-development-linux-x64-glibc.tar.gz`, reports `0.0.0-development` to Ekklesia, and records
its Git revision as the package's source revision. The release commit is the only place a release
version is written. `pnpm-lock.yaml` records no version of Signage itself, so it never changes.
**`compatibility` is never touched**: a new Signage version admits exactly the Ekklesia the reviewed `main` admits. Widening
or narrowing the Ekklesia range is a reviewed pull request, tested by CI against each Ekklesia it
claims, never a side effect of a release. Never edit the version files by hand to prepare a release.

## When a release fails

Nothing is ever deleted, moved, or overwritten, so **run the workflow again with the same version**: it
reads what exists and finishes the release. The run's log says where it stopped.

| It stopped | What exists | What to do |
| --- | --- | --- |
| Refused (the message says why), or any `prepare` step | nothing | Fix the cause and run again. No version is spent |
| **Record**: "Ruleset ... restricts creating ..." | nothing | Make the release App a bypass actor of that ruleset ([Settings the release needs](#settings-the-release-needs)), run again |
| **Record**: "main has moved" | nothing | Run again: a new run releases `main`'s current tip |
| **Record** or **Finalize**: "has other bytes than the artifact" | a draft release with a stray file | Delete the named file from the **draft** on GitHub, run again |
| **Record** or **Finalize**: "holds files this release did not build" | a draft with an extra file | Delete that file from the draft, run again |
| **Record**: "The draft's files changed while they were read back" | a draft someone changed during the run | Look at the draft on GitHub: delete any file this release did not build, then run again |
| **Record** or **Finalize**: "draft releases name v<version>" | several drafts for the tag | Delete all but one draft, run again |
| **Record**: "holds the ekklesia-release-manifest.json of another release" | a draft that an earlier run made as another release | Run again as the release the draft describes: the message says whether it is a pre-release |
| **Record**, **Verify** or **Finalize**: "was not handed on" or "is not the one `prepare` sealed" | nothing new | Run the workflow again; do not re-run only the later job with an artifact from another run |
| **Verify**: "as the draft served it has other bytes", "lists another digest", or "does not name" | a draft that differs from what was sealed | Look at the draft on GitHub: delete any file the release manifest does not name or that has other bytes, then run again |
| **Verify**: "lists no digest" | a draft file GitHub records no digest for | Delete that file from the draft and run again: the new run uploads it, and GitHub records its digest |
| **Finalize**: "is not immutable" | a published release | Turn on immutable releases ([Settings the release needs](#settings-the-release-needs)). The published release cannot be made immutable afterwards: tell the maintainer, who decides whether to release the next version |
| **Record** or **Finalize**, or the run was cancelled or the runner died | perhaps the branch, the tag, a draft | Run again |
| The version is "already released" | everything | Done: nothing to do |

A rerun after `release/v<version>` exists is a **resume**: it releases that recorded commit, never a
new one, even if `main` has moved on. It rebuilds and re-proves the package, which is byte-for-byte
reproducible, so files already on the draft match.

Do not delete `release/v<version>`, the tag, or a published release to retry. Do not edit
`release/v<version>`: a branch that is not exactly `main` plus the version edit is refused.

### A tag or release made by hand

The workflow refuses a version whose tag or published release exists without a `release/v<version>`
branch: something other than this workflow made it, so it cannot vouch for what the tag names. Before
this workflow existed, a release could be begun by creating it by hand, which tags `main`'s tip, whose
files state the *previous* version.

If that tag was **never part of a working release** (its release has no package files, and nobody has
installed from it), a maintainer may clear it:

1. Copy the release's title and notes.
2. Delete the release on GitHub (the release's **Delete** button). This keeps the tag.
3. Delete the tag (**Tags**, the tag's menu, **Delete tag**). A ruleset that protects `v*` tags must
   allow it, so this is an owner's step.
4. Optional: save the title and notes as a new **draft** for the same tag (step 2 of
   [Make a release](#make-a-release)).
5. Run **Release Signage** with that version.

If anyone may have installed from that tag, do not clear it: release the next version instead.

## Settings the release needs

The maintainer makes these before the first release; nothing in the workflow configures them
(ADR 0016, Consequences).

| Where | What | Needs |
| --- | --- | --- |
| `.github/release-maintainers.txt` | who may run a release | a reviewed change to `main` |
| A GitHub App owned by the organization, installed on this repository only | the only credential that pushes `release/v*` and the tags and manages releases, in `record` and `finalize` | **Contents: Read and write** and nothing else. Never give it push access to `main` |
| Variable `SIGNAGE_RELEASE_APP_ID` | the App's numeric ID, by which `plan` and `record` find it among the rulesets' bypass actors | the repository's Actions variables |
| Variable `SIGNAGE_RELEASE_APP_CLIENT_ID` | the App's client ID, to mint its token | the repository's Actions variables |
| Secret `SIGNAGE_RELEASE_APP_PRIVATE_KEY` | the App's private key | a secret of the `release` environment only |
| Environment `release` | holds the key; `record` and `finalize` run in it | **Deployment branches**: `main` only; **Required reviewers**: the maintainer |
| Rulesets for `refs/heads/release/v*` and `refs/tags/v*` | only the App creates them, and nobody moves or deletes them | one ruleset restricting creation, with the App as its only bypass actor; another restricting updates and deletions, with no bypass |
| Immutable releases | a published release's files and tag can never change | **Settings → General → Releases**: enable release immutability |
| The Actions job token | reading in `prepare` | `contents: read`, `checks: read`, `actions: read`, which the workflow sets |

No credential pushes to `main`, and `main`'s protection is untouched. A ruleset that would stop the App
is found by `plan` as far as its read-only token can see, and always by `record` before anything is
written.

## Testing the automation

```bash
python3 -m unittest ci/test_release.py ci/test_release_assets.py
bash ci/check-cleanup.sh
```

`ci/test_release.py` runs every phase as the workflow does against a fake GitHub (`ci/fake_github.py`)
that serves the API, uploads, downloads, and Git over HTTP, and enforces the rulesets with the release
App as their only bypass: a release of `0.3.0` from a `main` that states `0.0.0-development`, later
versions, dry runs, refusals, CI counted only from the GitHub Actions app's runs of `ci.yml`, a token
that is not the App's refused before anything is written, a release that does not become immutable,
failed builds, and interrupted releases. It also tests the GitHub client's own rules
(`ci/release_github.py`): the credential goes only to the API and upload hosts, a write never follows a
redirect, and a read follows one only to GitHub's download hosts. `ci/check-cleanup.sh` checks the
workflow's structure: the order of its phases, that no job writes with its own token, that only
`record` and `finalize` hold the App's token and run in the `release` environment after checking who
started the attempt, and that a dry run never reaches them. CI runs both
on every pull request. The real package and its install into Ekklesia are proven by the release's own
gate, and by a dry run.
