# 0017: `verify` checks the draft through what `record` read back

- Status: Accepted (2026-12-08)
- Date: 2026-12-08
- Amends: [0016](0016-github-native-releases-with-a-signed-release-authorization.md) decision 3 (the
  `verify` row)
- Related: Ekklesia [ADR 0108](https://github.com/ZayinSoftware/Ekklesia) (GitHub-native releases),
  Ekklesia [ADR 0115](https://github.com/ZayinSoftware/Ekklesia) (job credentials)

## Context

ADR 0016 decision 3 gives `verify` a read-only credential and has it check the draft's six files
against the sealed release manifest, byte for byte. GitHub lists a draft release, and serves its
files, only to a credential with push access ("Only users with push access will receive listings for
draft releases", GitHub's REST documentation for releases). A read-only `verify` cannot see the draft
at all, so it cannot do what decision 3 says.

`record` and `finalize` can see the draft: they hold the release App's token. Giving `verify` that
token would let it write, which decision 3 keeps out of `verify`.

## Decision

1. **`verify` stays read-only.** It holds the job's own `contents: read` token, no App token, and no
   `release` environment, as decision 3 says.
2. **`record` hands on what it read back.** After it has uploaded the files and read each one back
   with the App's token (as it already does), it hands the bytes it downloaded from the draft to
   `verify` as an artifact of the run, with the draft's ID and the SHA-256 GitHub lists for each file.
   That is every release file: the six files and the release manifest.
3. **`verify` checks those bytes against the sealed release manifest.** It trusts the manifest only at
   the SHA-256 `prepare` reported. Every file the manifest names must have been read back exactly
   once, with exactly the manifest's bytes and GitHub's listed digest, and there must be no other file.
4. **`verify` checks again what it can prove for itself.** From a checkout of the tag, with its own
   read-only token, it checks the following:
   - The tag `v<version>` and `release/v<version>` point at the manifest's commit.
   - That commit is the manifest's base with only the version edit.
   - The read-back Module Package names the version and that commit, and the Signage manifest inside
     it is that commit's own.
   - The read-back corresponding source, its metadata and the package pass Ekklesia's redistribution
     gate (`ekklesia-corresponding-source verify`). The gate checks that the files correspond exactly,
     by digest, and that the source archive is the canonical one its recipes produce.
5. **The five checks the authorization records** are proven as follows:

   | Check | Proven by |
   | --- | --- |
   | `release-commit` | `prepare` builds and checks the commit; `verify` checks it again, with the tag and the branch |
   | `module-package` | `prepare` checks the package it built; `verify` checks it again on the read-back bytes |
   | `integration` | `prepare` installs the exact sealed package into Ekklesia; a run reaches `verify` only if that passed |
   | `corresponding-source` | `prepare` builds and verifies it; `verify` runs the redistribution gate again on the read-back bytes |
   | `published-bytes` | `verify` checks the draft's bytes as `record` read them back |

6. **`finalize` keeps its own checks.** With the App's token, it checks the draft's files against the
   sealed manifest again before it publishes. After publishing, it reads the release back without a
   credential and verifies its authorization as an installer does. A file changed on the draft after
   `verify` is therefore never published.

## Consequences

- `verify` never sees the draft itself. What it checks is what `record` downloaded from it, handed on
  inside the same run. A file that changed on the draft afterwards is caught by `finalize`, before it
  publishes. A file that differs from what the authorization signed is caught after publishing, by
  `finalize`'s installer-style check and by every installer.
- No job gains a credential or a permission. The `verify` row of decision 3 reads as this ADR says.
  The rest of ADR 0016 is unchanged.

## Alternatives considered

- **Give `verify` the release App's token so it can read the draft.** Rejected: that token can write,
  and decision 3 keeps write access out of `verify`.
- **Drop the draft check from `verify`, leaving it to `record` and `finalize`.** Rejected: then
  `published-bytes` would rest only on the jobs that wrote the draft, and the authorization would record
  a check that no separate job had made.
