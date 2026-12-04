# Releasing Signage

> **Publishing is not enabled on GitHub yet.** Release Signage's first step refuses every run, dry runs
> included. This page describes the procedure as it worked on the previous Gitea host; it stays until
> GitHub-native publishing (trusted npm publishing, immutable releases, and the actor checks in every
> job) passes its security requirements and replaces the Gitea release calls in `ci/release.py`.

A Signage release is made by one manually started workflow, **Release Signage**
(`.github/workflows/release.yml`), run by a listed maintainer. It sets the version, proves the result,
packages it, and tags and publishes the Gitea release with its six files. There is no version-bump pull
request, nobody tags by hand, and nothing follows a release: `main` always states `0.0.0-development`,
and a released version exists only in its release commit, on `release/v<version>`, under the tag, and in
the published release. [ADR 0009](architecture/decisions/0009-one-workflow-releases.md) records the
release process, Ekklesia's own (platform ADR 0070) applied to Signage;
[ADR 0010](architecture/decisions/0010-versions-come-from-releases-not-main.md) where versions come from.

## Make a release

1. Make sure `main` holds what you want to release, and that CI passed on its latest commit.
2. Optional, for notes longer than a line: in Gitea, **Releases → New release**, tag `v<version>`
   (for example `v0.3.0`), write the title and notes, and choose **Save draft**. A draft creates no
   tag. The workflow uses its title and notes.
3. **Actions → Release Signage → Run workflow**, on `main`:

   | Input | What to enter |
   | --- | --- |
   | **Version** | `MAJOR.MINOR.PATCH`, such as `0.3.1`: no `v`, no suffix |
   | **Title** | Optional. Empty: the draft's title, or `Signage v<version>` |
   | **Notes** | Optional. Empty: the draft's notes, or notes generated from the pull requests merged since the last release. Markdown; `\n` starts a new line |
   | **Pre-release** | Ticked (the default before 1.0) |
   | **Dry run** | Tick it to rehearse: everything below is checked and built, nothing is changed |

4. When the run is green, the release is published. Read it back in Gitea; edit its notes there if you
   like (editing notes changes no file and no tag). Nothing else follows: `main` is not changed, and no
   pull request is opened.

A **dry run** checks the request, makes the release commit in the runner only, runs the whole gate,
builds the package and its corresponding source, installs that package into Ekklesia, and keeps the
result as the run's own artifact. It pushes no commit, branch, or tag, and creates no release or asset.
It may be run on any branch; an actual release runs only on `main`.

## What the workflow does

```text
prepare (read-only token)                                          publish (contents: write)
  plan ─▶ commit ─▶ check ─▶ gate ─▶ package ─▶ Ekklesia ─▶ source ─▶ seal ══▶ record ─▶ finalize
```

| Phase | What it does |
| --- | --- |
| **plan** (`ci/release.py plan`) | Refuses unless the caller is listed in `.github/release-maintainers.txt`, the run is on `main` (or is a dry run), the run's commit is still `main`'s tip, CI passed on it (`main`'s required checks), and the version is valid and new (below). Decides `fresh` or `resume`, and the notes |
| **commit** | Makes the release commit: `main`'s tip with only the version edit applied, written with Git's plumbing, authored `Signage release workflow <release@signage.invalid>`, message `chore(release): <version>`. Verifies it is exactly its parent plus that edit. Nothing is pushed: it reaches `publish` as a Git bundle |
| **check** | In a checkout of the release commit: it is that commit, unmodified, and every versioned file states the version. This is the version-consistency check the old publisher ran on `main`, now run on the commit that is released |
| gate | `pnpm install --frozen-lockfile`, `pnpm lint`, `typecheck`, `test`, `ci/check-cleanup.sh`, and the release tests, on the release commit |
| package | `ci/package.sh`, once, with the release commit as the package's source revision; `pnpm validate`; `ci/release-assets.py verify-package` |
| Ekklesia | The exact package installed into the lowest Ekklesia its range admits (`ci/platform.env`) and driven in real browsers (`ci/integration.sh`) |
| source | `ekklesia-corresponding-source acquire`, `build`, `verify` |
| **seal** | The six files (`ci/release-assets.py verify`), the package naming this version and the release commit, and the manifest inside the package byte-for-byte the release commit's. Writes `release-state.json` |
| **record** (`publish`) | Re-verifies the commit against `main`, pushes it as `release/v<version>`, prepares a **draft** release targeting it, and uploads every missing file, reading each back. Reversible |
| **finalize** | Verifies everything again, pushes tag `v<version>` at the release commit, publishes the release, then verifies the branch, the tag, the release, and every file downloaded **without** a credential |

The release files are, for version `X.Y.Z`:

```text
signage-X.Y.Z-linux-x64-glibc.tar.gz                              the Module Package
signage-X.Y.Z-linux-x64-glibc.tar.gz.sha256
signage-X.Y.Z-linux-x64-glibc-corresponding-source.tar.gz
signage-X.Y.Z-linux-x64-glibc-corresponding-source.tar.gz.sha256
signage-X.Y.Z-linux-x64-glibc.redistribution.json
signage-X.Y.Z-linux-x64-glibc.source-notice.txt
```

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
| **Record**: a permission message | possibly `release/v<version>` | Give the credential the missing right ([Credentials](#credentials)), run again |
| **Record** or **Finalize**: "has other bytes than the artifact" | a draft release with a stray file | Delete the named file from the **draft** in Gitea, run again |
| **Record** or **Finalize**: "holds files this release did not build" | a draft with an extra file | Delete that file from the draft, run again |
| **Finalize**: "Tag v<version> is protected" | the branch and a complete draft, no tag | Let the release credential create `v*` tags ([Credentials](#credentials)), run again |
| **Finalize**, or the run was cancelled or the runner died | the branch, a draft, perhaps the tag | Run again |
| The version is "already released" | everything | Done: nothing to do |

A rerun after `release/v<version>` exists is a **resume**: it releases that recorded commit, never a
new one, even if `main` has moved on. It rebuilds and re-proves the package, which is byte-for-byte
reproducible, so files already on the draft match.

Do not delete `release/v<version>`, the tag, or a published release to retry. Do not edit
`release/v<version>`: a branch that is not exactly `main` plus the version edit is refused.

### A tag or release made by hand

The workflow refuses a version whose tag or published release exists without a `release/v<version>`
branch: something other than this workflow made it, so it cannot vouch for what the tag names. Before
this workflow existed, a release could be begun by creating it in Gitea, which tags `main`'s tip, whose
files state the *previous* version.

If that tag was **never part of a working release** (its release has no package files, and nobody has
installed from it), a maintainer may clear it:

1. Copy the release's title and notes.
2. Delete the release in Gitea (**Releases → Edit → Delete**). This keeps the tag.
3. Delete the tag (**Tags → Delete**).
4. Optional: save the title and notes as a new **draft** for the same tag (step 2 of
   [Make a release](#make-a-release)).
5. Run **Release Signage** with that version.

If anyone may have installed from that tag, do not clear it: release the next version instead.

## Credentials

| Where | What | Needs |
| --- | --- | --- |
| `.github/release-maintainers.txt` | who may run a release | a reviewed change to `main` |
| Organization secret `EKKLESIA_RELEASE_TOKEN` | pushing `release/v*` and the tag, and managing the release, in `publish` | the release bot's token with `write:repository`. It is the Zayin organization's secret, shared with Ekklesia's own release workflow. The bot needs write access to this repository, and the `v*` tag protection rule must allow it. Never give it push access to `main` |
| The Actions job token | reading in `prepare`; `publish` falls back to it when the secret is absent | enough for the branch and the draft, but a protected `v*` tag refuses it |

No credential pushes to `main`, and branch protection is untouched. A missing right shows where it is
first needed: the branch and the draft at **Record**, the tag only at **Finalize** ("Tag v<version> is
protected"). Both stop before anything is published, and leave the branch and the draft for the rerun
to finish once the credential is fixed.

## Testing the automation

```bash
python3 -m unittest ci/test_release.py ci/test_release_assets.py
bash ci/check-cleanup.sh
```

`ci/test_release.py` runs every phase as the workflow does against a local bare repository and a fake
Gitea: a release of `0.3.0` from a `main` that declares `0.2.0`, later versions, dry runs, refusals,
failed builds, and interrupted releases. `ci/check-cleanup.sh` checks the workflow's structure: the
order of its phases, that only `publish` can write, and that a dry run never reaches it. CI runs both
on every pull request. The real package and its install into Ekklesia are proven by the release's own
gate, and by a dry run.
