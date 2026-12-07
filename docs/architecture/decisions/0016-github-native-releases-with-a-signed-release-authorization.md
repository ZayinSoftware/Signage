# 0016: Releases on GitHub, with Signage's own release App and a signed release authorization

- Status: Proposed
- Date: 2026-12-07
- Supersedes in part: [0009](0009-one-workflow-releases.md) (its Gitea calls, the shared release token,
  and decision 6's two jobs)
- Related: Ekklesia [ADR 0108](https://github.com/ZayinSoftware/Ekklesia) (GitHub-native releases,
  §14 for Signage, §18 to §20 for the release authorization and recovery), Ekklesia
  [ADR 0115](https://github.com/ZayinSoftware/Ekklesia) (job credentials and the verifier pin),
  Ekklesia [ADR 0105](https://github.com/ZayinSoftware/Ekklesia) (publishing disabled until it is
  ready), [0010](0010-versions-come-from-releases-not-main.md) (versions come from releases)

## Context

Release Signage still makes Gitea calls (`ci/release.py`) with a token shared with Ekklesia, and its
first step refuses every run because publishing is not enabled on GitHub. Ekklesia's ADR 0108 decides
how both repositories release on GitHub. Its §14 lists Signage's part and says this ADR records it.

Signage differs from Ekklesia in two ways that matter here:

- **It publishes nothing to npm.** Its release is one Module Package with its corresponding source, six
  files that travel together (Ekklesia ADR 0055). Nothing like npm's attended approval stands between
  a run and its immutable release.
- **Its installers trust it the same way.** An Ekklesia installation installs a Signage release only if
  the release is published and immutable and its release authorization verifies with the pinned
  verifier (0108 §18). Ekklesia's `deploy/scripts/release-authorization.mjs` already pins Signage as a
  signer, by its numeric repository and owner IDs, and the five checks its authorization must record:
  `release-commit`, `module-package`, `integration`, `corresponding-source` and `published-bytes`.

## Decision

1. **Signage's own release App.** Branches and tags are created only by a release GitHub App owned by
   the organization, with `contents: write` on this repository only, as for Ekklesia (0108 §4, D10).
   Its private key is held only by this repository's `release` environment. The shared
   `EKKLESIA_RELEASE_TOKEN` is removed. `release/v*` and `v*` have rulesets whose only creation bypass
   is the App, and nobody may move or delete them.
2. **A protected `release` environment that needs the maintainer's approval.** It admits only `main`
   and requires the maintainer's approval before each job that uses it starts (0108 §14, D11), because
   no npm approval stands between a run and its release.
3. **The same jobs and credentials as Ekklesia's, without npm** (0108 §1, §2, §8; ADR 0115 §1):

   | Job | Credential | Does |
   | --- | --- | --- |
   | `prepare` | the job's read-only token | Plans, makes the release commit, runs the gate, builds the Module Package once, installs it into Ekklesia, builds the corresponding source, and seals the release manifest |
   | `record` | the App's token, `release` environment | Pushes `release/v<version>` and the tag, and prepares the complete draft release, reading every file back |
   | `verify` | read-only | Checks the draft's six files against the sealed manifest, byte for byte |
   | `authorize` | `contents: read`, `id-token: write`, `attestations: write`; `release` environment; no App token | Signs the release authorization once per version, and verifies it with the pinned verifier |
   | `finalize` | the App's token, `release` environment | Keeps the authorization beyond Write's reach, then publishes the immutable release with the bundle, and reads it back anonymously |
   | `abandon` | the App's token only, `release` environment | Deletes the draft of a version the maintainer's record resolves |

   Only `authorize` holds `attestations: write`, and no job holds `contents: write` with its own token.
   The repository enables immutable releases.
4. **The release authorization is Ekklesia's statement, built and verified by Ekklesia's code.** The
   statement, its subjects and its verification are defined once, in Ekklesia's
   `deploy/scripts/release-authorization.mjs`. Signage's workflow takes that file from the released
   Ekklesia commit its integration test already pins by full commit (`ci/platform.env`), and runs it
   with Node. Signage never restates the statement or the verifier. The authorization covers
   the release manifest and every other release file by SHA-256, records the five checks above as
   passed, and is signed by the pinned `actions/attest`. It is verified with the pinned verifier, which
   reaches only Sigstore's TUF origin (ADR 0115 §3, §4).
5. **One authorization per version, kept beyond Write's reach** (0108 §20). `authorize` looks for an
   earlier authorization of the version, in the kept copy and then in GitHub's attestation store, and
   signs only when there is none. Before it changes anything, `finalize` keeps the bundle and every file
   it covers in one parentless commit on `release-authorization/v<version>`, under rules the App itself
   cannot bypass. A new run of a kept version publishes the kept files, never its own.
6. **The manifest carries the classification.** The release manifest records whether the release is a
   pre-release, and `finalize` publishes it as that.
7. **One release at a time, with Signage's own record** (0108 §20 without its npm part). A version is
   unresolved from the moment its tag or release branch exists until its release is published and
   immutable, or `.github/unfinished-releases.txt` on `main` records it. Signage's record has two
   resolutions: `abandoned`, for a version never authorized, and `unavailable`, for an authorized one
   that can no longer be published, with its bundle at
   `.github/release-authorizations/v<version>.sigstore.json`. There is no `withdrawn`, since nothing is
   on npm. Another unresolved version stops every run.
8. **Publishing stays disabled until the maintainer enables it** (Ekklesia ADR 0105 §3). The first step
   of every job that starts a run keeps refusing it until then. The work lands in reviewed slices:
   this record; the GitHub calls and the release App; `verify`, `authorize` and `finalize`; the record
   and `abandon`. Each is proven against a fake GitHub before the first real release.

## Consequences

- Signage's release tooling (`ci/release.py`) changes its Gitea calls for GitHub's. Its offline tests
  move from the fake Gitea to a fake GitHub, with the rulesets and the App bypass.
- A Signage release needs the maintainer twice: to start it, and to approve each job in the `release`
  environment.
- An Ekklesia installation verifies a Signage release exactly as it verifies an Ekklesia one, by one
  definition in Ekklesia.
- A change to the statement or the verifier is made once, in Ekklesia. Signage takes it by moving its
  platform pin, in a reviewed pull request.
- The maintainer creates the release App, its rulesets, the `release` environment and the
  `release-authorization/v*` rules before the first release. Nothing here configures them.

## Alternatives considered

- **Share Ekklesia's release App.** Rejected: one key would write to both repositories, and 0108 §4
  gives each repository its own.
- **Restate the statement and the verifier in Python.** Rejected: two definitions of what a release
  authorization is could disagree, and an installer trusts only Ekklesia's.
- **No `release` environment approval, as Ekklesia's npm approval does not apply.** Rejected by the
  maintainer (D11): without it, nothing attended stands between a run and an immutable release.
