# Releasing Signage

A Signage release is made by one manually started workflow, **Release Signage**
(`.github/workflows/release.yml`), run by a listed maintainer. It sets the version, proves the result,
packages it, and records and publishes the GitHub release with its six files. There is no version-bump pull
request, nobody tags by hand, and nothing follows a release: `main` always states `0.0.0-development`,
and a released version exists only in its release commit, on `release/v<version>`, under the tag, and in
the published release. [ADR 0009](architecture/decisions/0009-one-workflow-releases.md) records the
release process, Ekklesia's own (platform ADR 0070) applied to Signage;
[ADR 0016](architecture/decisions/0016-github-native-releases-with-a-signed-release-authorization.md) how
it releases on GitHub, with its own release App and a signed release authorization;
[ADR 0010](architecture/decisions/0010-versions-come-from-releases-not-main.md) where versions come from.
`prepare`, `record`, `authorize`, `finalize` and `abandon` take Ekklesia's release authorization code
from the released Core `ci/platform.env` pins, `v0.2.13`.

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
   | **Abandon** | Leave it unticked. It deletes a resolved version's draft instead of releasing ([Abandon a version](#abandon-a-version)), and is refused with **Dry run** |

4. Approve the `record` job, then the `authorize` job, then the `finalize` job, when GitHub asks: they
   run in the `release` environment, which waits for the maintainer's approval (ADR 0016 decision 2).
   Before approving `authorize`, you may look at the draft release `record` prepared: once `authorize`
   has signed, the version has its one authorization.
5. When the run is green, the release is published and immutable. Read it on GitHub; edit its notes
   there if you like (editing notes changes no file and no tag). Nothing else follows: `main` is not
   changed, and no pull request is opened.

A **dry run** checks the request, makes the release commit in the runner only, runs the whole gate,
builds the package and its corresponding source, installs that package into Ekklesia, and keeps the
result as the run's own artifact. It pushes no commit, branch, or tag, and creates no release or asset.
It may be run on any branch; an actual release runs only on `main`.

## What the workflow does

```text
prepare (read-only token)                                          release environment
  plan ─▶ commit ─▶ check ─▶ gate ─▶ package ─▶ Ekklesia ─▶ source ─▶ seal ══▶ record ═════════════════▶ finalize
                                                                     (App token) ╲                 ▲  (App token)
                                                                                  verify ─▶ authorize
                                                                       (read-only token)   (ID token)
```

| Phase | What it does |
| --- | --- |
| **plan** (`ci/release.py plan`) | Refuses unless the user who started the run and the user who triggered this attempt are listed in `.github/release-maintainers.txt`, the run is on `main` (or is a dry run), the run's commit is still `main`'s tip, CI passed on it, and the version is valid and new (below). CI counts only when the GitHub Actions app ran each check `main`'s rules require for `ci.yml` on that commit (Ekklesia ADR 0108 §3). Reads the rulesets as far as its read-only token can, so one that would stop the release App is found before anything is built. [One release at a time](#one-release-at-a-time): refuses while another version is unresolved, a version `main`'s record lists, or a line of that record that does not hold, checking the record and other versions' releases with Ekklesia's pinned verifier. Decides `fresh` or `resume`, and the notes |
| **commit** | Makes the release commit: `main`'s tip with only the version edit applied, written with Git's plumbing, authored `Signage release workflow <release@signage.invalid>`, message `chore(release): <version>`. Verifies it is exactly its parent plus that edit. Nothing is pushed: it reaches `record` as a Git bundle |
| **check** | In a checkout of the release commit: it is that commit, unmodified, and every versioned file states the version. This is the version-consistency check the old publisher ran on `main`, now run on the commit that is released |
| gate | `pnpm install --frozen-lockfile`, `pnpm lint`, `typecheck`, `test`, `ci/check-cleanup.sh`, and the release tests, on the release commit |
| package | `ci/package.sh`, once, with the release commit as the package's source revision; `pnpm validate`; `ci/release-assets.py verify-package` |
| Ekklesia | The exact package installed into the lowest Ekklesia its range admits (`ci/platform.env`) and driven in real browsers (`ci/integration.sh`) |
| source | `ci/moved-sources.sh`, then `ekklesia-corresponding-source acquire`, `build`, `verify`. The script fetches a recorded source file whose address now serves another one, from the commit it was made from; its recorded SHA-256 still decides. It goes when `@ekklesia/module-pack` gets that file by itself ([Ekklesia #408](https://github.com/ZayinSoftware/Ekklesia/issues/408)) |
| **seal** | The six files (`ci/release-assets.py verify`), the package naming this version and the release commit, and the manifest inside the package byte-for-byte the release commit's. Refuses a file larger than GitHub takes (a release file of 2 GiB, or a release manifest over 100 MiB), in a dry run too. Writes the [release manifest](#the-release-manifest) and `release-state.json`, and reports the release manifest's SHA-256 as the job's output |
| **record** (job) | Checks who started this attempt and that the release manifest it received is the one `prepare` sealed (by SHA-256), then, with the release App's token: re-verifies the commit against `main` (which must not have moved since `prepare`, unless the version was already recorded), checks [one release at a time](#one-release-at-a-time) again against `main` as it is now, with the drafts its token sees, refuses if a ruleset would stop the App, prepares a **draft** release, pushes `release/v<version>` and tag `v<version>` at the release commit, and uploads every missing file and the release manifest, reading each back. Hands the bytes it read back to `verify`. Nothing is published |
| **verify** (job) | Read-only: the job's own `contents: read` token, no environment and no App token ([ADR 0017](architecture/decisions/0017-verify-reads-the-draft-through-records-read-back.md)). A read-only token cannot see a draft, so it checks the draft's files as `record` read them back: exactly the files the sealed release manifest names, each once, byte for byte, with the digest GitHub lists. Then it checks again what it can prove for itself: the tag and `release/v<version>` are the release commit, which is the manifest's base with only the version edit; the read-back package names the version and that commit and carries its manifest; and Ekklesia's redistribution gate (`ekklesia-corresponding-source verify`), with the tools the tag locks, passes the read-back package, corresponding source and metadata |
| **authorize** (job) | Signs the [release authorization](#the-release-authorization), with the job's own ID token and no App token or secret. Checks who started this attempt and the release manifest's SHA-256, and that `main`'s record does not list the version, fetches Ekklesia's release authorization code from the released Core `ci/platform.env` pins, and looks for an earlier authorization of the version, in its kept copy and then in GitHub's attestation store, with its read-only token. With none, it signs from a run at the release manifest's base, through `actions/attest`; with one of exactly this release, it signs nothing and hands that one on. Either way it verifies the authorization with Ekklesia's pinned verifier over every file, as an installer does, and hands it on with its SHA-256 |
| **finalize** (job) | Checks who started this attempt and the release manifest's SHA-256, and that `main`'s record does not list the version, fetches Ekklesia's code and verifier before it holds a credential, then, with the release App's token: verifies everything again, takes the authorization only at the SHA-256 `authorize` reported, keeps it with the release manifest it signed on `release-authorization/v<version>`, publishes the release with it as the release manifest classifies it (GitHub's latest release only moves forward, never to a pre-release), and reads it back **without** a credential until GitHub reports it published and immutable, with every file's exact bytes and the authorization verifying over what anyone downloads |
| **abandon** (job, instead of a release) | Only with **Abandon** ticked, on `main`, and nothing else runs. Checks who started this attempt, fetches Ekklesia's code and verifier before it holds a credential, then, with the release App's token: refuses unless `main`'s record lists the version and every line of it holds, then deletes the version's drafts. The tag and the release branch stay ([Abandon a version](#abandon-a-version)) |

The release files are, for version `X.Y.Z`:

```text
signage-X.Y.Z-linux-x64-glibc.tar.gz                              the Module Package
signage-X.Y.Z-linux-x64-glibc.tar.gz.sha256
signage-X.Y.Z-linux-x64-glibc-corresponding-source.tar.gz
signage-X.Y.Z-linux-x64-glibc-corresponding-source.tar.gz.sha256
signage-X.Y.Z-linux-x64-glibc.redistribution.json
signage-X.Y.Z-linux-x64-glibc.source-notice.txt
ekklesia-release-manifest.json                                    the release manifest
ekklesia-release-authorization.sigstore.json                      the release authorization
```

### The release manifest

`ekklesia-release-manifest.json` says what the release is, in the format Ekklesia's verifier reads on
every release it installs, Signage's included (`parseReleaseManifest` in Ekklesia's
`deploy/scripts/release-authorization.mjs`; [ADR 0016](architecture/decisions/0016-github-native-releases-with-a-signed-release-authorization.md)
decisions 4 and 6). Its name is Ekklesia's, because Ekklesia's installer looks for it by that name. It
names the repository, the version, the tag, the release branch, the release commit and its base (the
`main` commit it was made from), the run that sealed it, whether the release is a **pre-release**, the
SHA-256 and size of each of the six other files, no npm packages, and `main`'s rules and the CI evidence
the release was checked against. The release authorization signs it.

The **pre-release classification is the manifest's**: `finalize` publishes the release as the manifest
says, whatever the draft was changed to on GitHub. `record` and `finalize` trust what `prepare` handed
on only once its release manifest has the SHA-256 `prepare` reported and every other file and the state
agree with it.

A new run of a recorded release seals its own manifest, naming its own run. While the release is a
draft, `record` replaces the earlier run's manifest only when both describe the same release: the same
version, commits, classification and files. A run that would release it differently, as a full release
instead of a pre-release for example, is refused before anything is written; run it again as the release
the draft describes.

### The release authorization

`ekklesia-release-authorization.sigstore.json` is a Sigstore bundle: Ekklesia's release authorization
statement (its `authorizationStatement`, predicate `release-authorization/v1`) of the release manifest
and every other file by SHA-256, signed by `authorize` with the release workflow's own identity on
`main` (ADR 0016 decisions 4 and 5; Ekklesia ADR 0108 §18). Every Ekklesia installer verifies it with
Ekklesia's pinned verifier before it trusts anything the release carries, and `authorize` and
`finalize` verify it the same way. The signature names the run's commit, which Ekklesia's verifier
requires to be the release manifest's base, so only a run at that commit signs, and only the run that
sealed the release manifest.

#### One authorization per version

A version is authorized once. `authorize` looks for an earlier authorization before it signs: in the
kept copy first, then in GitHub's attestation store by the SHA-256 of every file. One of exactly this
release (the same release manifest and files) is handed on and nothing new is signed; one of another
release manifest or other files stops the run, and nothing is signed.

`finalize` keeps the authorization and the release manifest it signed, before it publishes anything, as
a commit of its own with no parent on `release-authorization/v<version>`. Rulesets let only the release
App create it, and nobody, the App included, move or delete it, so it is beyond the reach of anyone with
Write. The manifest names each of the six files by SHA-256 and size, so the two say exactly what was
signed. The six files are not in it: GitHub refuses a push with a file over 100 MiB, and Signage's
corresponding source is larger ([ADR
0020](architecture/decisions/0020-the-kept-copy-is-the-authorization-and-the-manifest-it-signed.md)). A
kept copy is never changed: `finalize` compares an existing one with what it publishes, and refuses one
that is not a single parentless commit of exactly these two files.

Before it keeps or publishes anything, whether the copy is new or was kept by an earlier attempt,
`finalize` checks those rulesets. Only a repository administrator is shown who may bypass a ruleset, so
an administrator verifies them ([Verifying the rulesets](#verifying-the-rulesets)), and `finalize` trusts
that verification only while GitHub says none of them has changed since. The App's own token also shows
that it cannot bypass the rules that stop the copy moving or being deleted.

So once a run's `authorize` has signed, **finish that run by re-running its failed jobs**: the rerun
keeps the run's own inputs, commit, and run number, and hands on what it signed. A new run of an
authorized version is refused until `finalize` has kept the authorization.

Until then, a new run's `record` never replaces the signed release manifest on the draft, which may be
the only copy of what was signed outside the signing run's artifact. Once it is kept, a new run of the
same version may also finish it. The new run seals its own release
manifest, which names its own run, but it publishes the kept manifest and authorization instead, with
the six files it built, and it signs nothing. It does so only when the kept copy is exactly this
release: a release manifest that differs from its own only in the run and what that run found about
`main`, so it names the same six files, each by the SHA-256 this run built. `finalize` replaces this
run's own release manifest on the draft with the kept one before it publishes. A kept copy of anything
else stops the run, and nothing is published for that version.

So a new run must build the same bytes again. When it cannot, re-running the signing run's failed jobs
still can finish the version, because they use the files that run built. GitHub allows that for 30 days
after the run started. After that the version is recorded `unavailable` ([One release at a
time](#one-release-at-a-time)), with the two files the kept copy holds.

### Which versions are allowed

The version must be the **next patch, minor, or major** after the highest released version: every
`v*` tag, every published release, and every release made before the move to GitHub, never `main`'s
files (which always state `0.0.0-development`). This repository has none of the earlier releases'
tags, so [`.github/earlier-releases.txt`](../.github/earlier-releases.txt) lists them (Ekklesia ADR
0108 §13): `0.1.1` to `0.3.0`, checked against the Gitea archive. It changes only in a reviewed pull
request, and a line that is not a version, or a version listed twice, stops every run.
With `0.3.0` the highest, that is `0.3.1`, `0.4.0`, or `1.0.0`. A version that exists is never reused, a skipped
version (`0.30.0` for `0.3.0`) is refused as a likely typo, and older lines receive no release.

### One release at a time

A version is **unresolved** from the moment its tag or `release/v<version>` branch exists until one of
these holds ([ADR 0016](architecture/decisions/0016-github-native-releases-with-a-signed-release-authorization.md)
decision 7):

- **Finished.** It is installable under Ekklesia's checks. Its release is published and immutable, and
  holds its release manifest, its authorization, and exactly the files that manifest names, with the
  SHA-256 it gives each. The authorization, downloaded as anyone downloads it, verifies over that
  manifest with Ekklesia's pinned verifier, as an installer verifies it. As the installer also checks,
  its tag and its release branch both name the release commit that manifest names, whose only parent
  is the manifest's base, in `main`'s history. A published release alone does not finish a version.
- **Resolved by the maintainer.** `.github/unfinished-releases.txt` on `main` lists it. Only a reviewed
  pull request with the maintainer's code-owner review changes that file.

Another unresolved version stops every run. Finish it by running the release again with that version
(or, once its run has signed, by re-running that run's failed jobs), or resolve it in the record.
`plan` checks this, and `record` checks it again against `main` as it is then, before it writes
anything. Evidence that cannot be read is a refusal. A version the record lists is **spent**: no run
records, authorizes, keeps or publishes it, and the next release takes the next version. `authorize`
and `finalize` read the record on `main` again before anything else, and a record they cannot read,
or one with a line that is not one of the two forms below, stops them: whether the version is spent
cannot be told from it. A `main` with no record at all lists nothing.

The record has two resolutions, one line each. A `#` starts a comment, so a reason never holds one:

```text
<version> abandoned <YYYY-MM-DD> <reason>
<version> unavailable <YYYY-MM-DD> sha256:<release manifest digest> <reason>
```

- **`abandoned`** is for a version that was **never authorized**. Every run checks that
  `release-authorization/v<version>` does not exist. `record`, whose token sees drafts, also checks
  that no draft of the version carries an authorization, and that GitHub's attestation store holds
  none by the SHA-256 of any file on its drafts. The store can be read only by a file's SHA-256, so once
  the drafts are gone, the kept copy is what is left to check. An authorized version is never
  abandoned.
- **`unavailable`** is for an authorized version that can no longer be published, such as one whose
  authorizing run can no longer be re-run before `finalize` kept it. Its pull request adds three
  files:
  - the line;
  - the authorization bundle, as `.github/release-authorizations/v<version>.sigstore.json`. It is in
    the authorizing run's `release-authorized` artifact, on the kept copy, or in GitHub's attestation
    store under the release manifest's SHA-256;
  - the release manifest it authorizes, byte for byte, as
    `.github/release-authorizations/v<version>.manifest.json`. Any copy whose SHA-256 is the line's
    digest is that manifest, wherever you find it: on the draft, in the run's `release-prepared`
    artifact, or on the kept copy.

  Every run checks this record against `main` alone. The manifest must be there with the line's digest,
  and the bundle must verify over it with the pinned verifier. Nothing is read from a draft or a branch,
  so deleting the draft never reopens the version. A missing file, or a manifest with other bytes,
  resolves nothing, and the run says which file is wrong.

No published release may name a recorded version, because no release run made it: look at it before
running again. A version whose authorization was signed, but whose release manifest survives nowhere,
cannot be recorded. It stays unresolved and stops every run until the maintainer decides it in a new
ADR.

### Abandon a version

Once `main`'s record resolves a version, its draft release is a leftover. **Abandon** deletes it:

1. Record the version in `.github/unfinished-releases.txt` through a reviewed pull request, as above,
   and merge it.
2. **Actions → Release Signage → Run workflow**, on `main`, with the version and **Abandon** ticked,
   and **Dry run** not ticked: abandon deletes, so a run with both is refused before any credential
   exists. Nothing else runs: no `prepare`, no release.
3. Approve the `abandon` job when GitHub asks. It runs in the `release` environment with the release
   App's token.

It refuses unless `main`'s record lists the version and every line of that record holds, checked as
every run checks it, with the drafts the App's token sees: no published release names a recorded
version, and an `abandoned` one has no authorization, in the kept copy, on a draft, or in GitHub's
attestation store. So it never deletes the draft of an authorized version recorded `abandoned`, and
never the draft of an `unavailable` one until `main` holds its bundle and release manifest. Then it
deletes every draft of the version. The tag, the release branch and any kept copy stay, and the version
stays spent. Deleting a draft resolves nothing by itself: the record does. Running it again deletes
nothing more.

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

A release run never deletes, moves, or overwrites anything, so **run the workflow again with the same version**: it
reads what exists and finishes the release. The run's log says where it stopped. Once a run's
`authorize` job has signed, **re-run that run's failed jobs** instead
([One authorization per version](#one-authorization-per-version)).

| It stopped | What exists | What to do |
| --- | --- | --- |
| Refused (the message says why), or any `prepare` step | nothing | Fix the cause and run again. No version is spent |
| **Plan** or **Record**: "v<version> is still unresolved" | another version's tag or release branch, and perhaps its draft | Finish that version: run the release again with it, or re-run the failed jobs of the run that authorized it. If it can never be finished, resolve it in `.github/unfinished-releases.txt` ([One release at a time](#one-release-at-a-time)) |
| **Plan** or **Record**: "v<version>'s published release does not finish it" | a published release that is not immutable, holds other files, whose authorization does not verify, or whose tag or release branch is missing or names another commit | Tell the maintainer. No run can finish it, and it stops every run until the maintainer looks at it, removes it if nobody may rely on it, and records the version ([One release at a time](#one-release-at-a-time)) |
| **Plan** or **Record**: "... records <version> as abandoned, but it has a release authorization" | an authorized version recorded as abandoned | Correct the record: finish the version, or record it `unavailable` with its bundle and release manifest |
| **Plan** or **Record**: "... records <version> as unavailable, but main has no ...", "is not the release manifest it names", or "does not verify" | a record whose files on `main` are missing or wrong | Add or correct the named file on `main` in a reviewed pull request |
| **Plan**: "Version <version> was abandoned" or "is recorded unavailable"; **Authorize** or **Finalize**: "the version is spent" | the spent version's traces | Nothing more is released as that version: release the next one |
| **Authorize** or **Finalize**: "... is not a record this run can read" | the version's tag, branch and draft | Correct `.github/unfinished-releases.txt` on `main` in a reviewed pull request, then re-run the failed jobs |
| **Abandon**: "<version> is not recorded", or a line of the record that does not hold | the version's tag, branch and draft, unchanged | Record the version, or correct the named line, through a reviewed pull request, then run **Abandon** again |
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
| **Authorize**: "fetch-platform: cannot fetch the pinned platform ref", or "Ekklesia's release authorization code ... is not here" | a draft, nothing signed | GitHub could not be reached: `prepare` and `record` fetched the same pin before this. Nothing is signed; the draft waits. Re-run the failed jobs |
| **Authorize**: "This run is at ..., not v<version>'s base" | a draft, nothing signed | `main` moved on after the release was recorded. Re-run the failed jobs of the run that recorded it: it runs at the base |
| **Record**: "holds the ekklesia-release-manifest.json that v<version>'s release authorization signed, and that authorization is not kept yet" | a draft holding an earlier run's signed release manifest | The new run leaves the draft alone, so the signed manifest survives. Re-run the failed jobs of the run that signed it ([One authorization per version](#one-authorization-per-version)) |
| **Authorize**: "already authorized ... for another release manifest", or "with other files" | an authorization signed by another run, not yet kept | Re-run the failed jobs of the run that signed it ([One authorization per version](#one-authorization-per-version)). Never sign again |
| **Authorize** or **Finalize**: "release-authorization/v<version> keeps another release", "holds other files than the authorization and ekklesia-release-manifest.json", or "holds no ekklesia-release-manifest.json" | a kept authorization of a release other than this run's | Nothing more is published for that version. Run the release again exactly as the kept release manifest describes it, or tell the maintainer ([One authorization per version](#one-authorization-per-version)) |
| **Authorize**: signing or verifying (network, Sigstore) | a draft; perhaps an authorization in GitHub's store | Re-run this run's failed jobs: it hands on what this run signed |
| **Finalize**: "No repository administrator has verified the rulesets", "changed after a repository administrator verified it", "No verified ruleset stops anyone but the release App creating", or "No verified ruleset that nobody may bypass stops anyone" | an authorized draft; perhaps its kept copy; nothing published | Add or correct the `release-authorization/v*` rulesets ([Settings the release needs](#settings-the-release-needs)), [verify them](#verifying-the-rulesets), then re-run this run's failed jobs |
| **Finalize**: "could not be created: GitHub refused the push" | an authorized draft; nothing kept or published | The message names GitHub's reason. A ruleset (GH013): correct it ([Settings the release needs](#settings-the-release-needs)), [verify the rulesets](#verifying-the-rulesets), then re-run this run's failed jobs. A file too large (GH001): the release code at that commit cannot keep the authorization, and a re-run runs the same code. Record the version `unavailable` ([One release at a time](#one-release-at-a-time)), and release the next one with that corrected |
| **Finalize**: "could not be created (the push failed" | an authorized draft; nothing kept or published | GitHub could not be reached, or gave no reason this tool knows. Re-run this run's failed jobs |
| **Prepare**, at the seal: "GitHub takes a release file only under", or "GitHub takes a file in a push only up to" | nothing | The file it names is too large to release. Make it smaller in a pull request, then run again |
| **Authorize** or **Finalize**: "is not one parentless commit", or "holds something other than plain files" | a `release-authorization/v<version>` this tool did not keep | Nothing is signed or published from it, and it is never changed. Tell the maintainer: someone who may bypass the rulesets made it |
| **Finalize**: "is not the release authorization `authorize` verified and handed on" | an authorized draft | Re-run this run's failed jobs, `authorize` included |
| **Finalize**: "is not immutable" | a published release | Turn on immutable releases ([Settings the release needs](#settings-the-release-needs)). The published release cannot be made immutable afterwards: tell the maintainer, who decides whether to release the next version |
| **Record**, or the run was cancelled or the runner died before `authorize` signed | perhaps the branch, the tag, a draft | Run again |
| **Finalize**, or the run was cancelled or the runner died after `authorize` signed | an authorized draft; perhaps its kept copy | Re-run this run's failed jobs |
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

The maintainer made these before publishing was enabled, and keeps them; nothing in the workflow
configures them (ADR 0016, Consequences). A dry run needs only the first and the last; a release needs
every one.

| Where | What | Needs |
| --- | --- | --- |
| `.github/release-maintainers.txt` | who may run a release | a reviewed change to `main` |
| A GitHub App owned by the organization, installed on this repository only | the only credential that pushes `release/v*`, `release-authorization/v*` and the tags and manages releases, in `record`, `finalize` and `abandon` | **Contents: Read and write** and nothing else. Never give it push access to `main` |
| Variable `SIGNAGE_RELEASE_APP_ID` | the App's numeric ID, by which `plan` and `record` find it among the rulesets' bypass actors | the repository's Actions variables |
| Variable `SIGNAGE_RELEASE_APP_CLIENT_ID` | the App's client ID, to mint its token | the repository's Actions variables |
| Secret `SIGNAGE_RELEASE_APP_PRIVATE_KEY` | the App's private key | a secret of the `release` environment only |
| Environment `release` | holds the key; `record`, `authorize` and `finalize` run in it | **Deployment branches**: `main` only; **Required reviewers**: the maintainer |
| Rulesets for `refs/heads/release/v*` and `refs/tags/v*` | only the App creates them, and nobody moves or deletes them | one ruleset restricting creation, with the App as its only bypass actor; another restricting updates and deletions, with no bypass |
| Rulesets for `refs/heads/release-authorization/v*` | the kept authorization: only the App creates it, and nobody moves or deletes it | one ruleset restricting creation, with the App as its only bypass actor; another restricting updates, deletions and force pushes, with no bypass. `finalize` refuses to keep or publish anything without them |
| Variable `SIGNAGE_RELEASE_AUTHORIZATION_RULESETS` | those rulesets, as an administrator verified them | a variable of the `release` environment, set to what `release.py rulesets` prints ([Verifying the rulesets](#verifying-the-rulesets)), and set again after any change to them |
| Immutable releases | a published release's files and tag can never change | **Settings → General → Releases**: enable release immutability |
| The Actions job token | reading in `prepare`; signing in `authorize` | `contents: read`, `checks: read`, `actions: read` in `prepare`, and `contents: read`, `id-token: write`, `attestations: write` in `authorize` only, which the workflow sets |

No credential pushes to `main`, and `main`'s protection is untouched. A ruleset that would stop the App
is found by `plan` as far as its read-only token can see, and always by `record` before anything is
written.

### Verifying the rulesets

GitHub shows who may bypass a ruleset only to someone who may edit it, so neither the App nor the job
token can see whether anyone else may create, move or delete a kept authorization. A repository
administrator checks the `release-authorization/v*` rulesets with their own credential, and the release
keeps that check as the `release` environment's variable. From a clone of this repository, signed in to
`gh` as an administrator:

```bash
GITHUB_SERVER_URL=https://github.com GITHUB_REPOSITORY=ZayinSoftware/Signage \
RELEASE_APP_ID=<the App's numeric ID> RELEASE_TOKEN="$(gh auth token)" \
python3 ci/release.py rulesets
```

It refuses, and prints no value, unless a ruleset restricts creating `release-authorization/v*` with the
release App as its only bypass actor, and rulesets with no bypass at all restrict updating and deleting
it. Otherwise it prints one line: each such ruleset, what it was checked for, and when GitHub last
changed it, in UTC. Set that line as the variable, for example with
`gh variable set SIGNAGE_RELEASE_AUTHORIZATION_RULESETS --env release --body '<the line>'`.

`finalize` compares each ruleset's last change with the line. Any change to one of them, its bypass
list included, makes `finalize` refuse until an administrator verifies them again and sets the new line.
It compares the moment, not the text: GitHub writes a ruleset's times in the reader's time zone, so an
administrator and the App read the same change differently.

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
failed builds, and interrupted releases. The release authorization is signed and verified with
Ekklesia's own code, taken from the Core commit `ci/platform-main.env` pins (releases take it only from
`ci/platform.env`), Ekklesia's test Sigstore instance (`tests/test-sigstore.ts`), and the real pinned
`gh` verifier given only that instance's root, as Ekklesia's own tests do: a version is signed once,
reused by a rerun, kept on a parentless `release-authorization/v<version>` commit only while the
rulesets an administrator verified protect it, and published, a new run of a kept version publishing
the kept release manifest, and every refusal on the way. The fake GitHub refuses a push with a file over
100 MiB, as GitHub does, and a release whose corresponding source is larger than that is published. One
release at a time is tested the same way: the
earlier releases are finished only while their authorizations verify and their tags and release
branches name the commit they authorize, an unfinished version stops the next one until main's record
resolves it, a record `main` breaks after `record` stops `authorize` and `finalize`, an authorized version is never accepted as abandoned, `abandon`
deletes only the drafts of a version every line of the record resolves and keeps its tag and branch, an
`unavailable` record holds only with its bundle and manifest on main, and a version the record lists
is never authorized or published. `SIGNAGE_TEST_GH_ARCHIVE` may name an already acquired verifier archive. It
also tests the GitHub client's own rules
(`ci/release_github.py`): the credential goes only to the API and upload hosts, a write never follows a
redirect, and a read follows one only to GitHub's download hosts. `ci/check-cleanup.sh` checks the
workflow's structure: the order of its phases, that no job writes with its own token, that only
`record`, `finalize` and `abandon` hold the App's token, that only `authorize` can sign and holds no
secret, that these four run in the `release` environment after checking who started the attempt, that
Ekklesia's code comes only from `ci/platform.env`'s Core, that a dry run never reaches them, and that
`abandon` runs only on `main`, instead of a release, after fetching the verifier. CI runs both
on every pull request. The real package and its install into Ekklesia are proven by the release's own
gate, and by a dry run.
