# 0020: The kept copy is the authorization and the release manifest it signed

- Status: Accepted
- Date: 2026-12-28
- Amends: [0016](0016-github-native-releases-with-a-signed-release-authorization.md) decision 5 (what
  `finalize` keeps, and what a new run of a kept version publishes)
- Related: [0017](0017-verify-reads-the-draft-through-records-read-back.md), Ekklesia
  [ADR 0108](https://github.com/ZayinSoftware/Ekklesia) §20 (one authorization per version), Ekklesia
  [ADR 0055](https://github.com/ZayinSoftware/Ekklesia) (a package travels with its corresponding
  source)

## Context

ADR 0016 decision 5 has `finalize` keep "the bundle and every file it covers in one parentless commit on
`release-authorization/v<version>`", before it publishes anything. Two parts of that sentence do
different work:

- The **bundle and the release manifest** say what was signed. The manifest names every other release
  file by SHA-256 and size, and the bundle signs the manifest and those same digests.
- The **other six files** are the release itself. One is the corresponding source, 207,241,934 bytes for
  0.4.0.

GitHub refuses a push that holds a file over 100 MiB. So the first real release, 0.4.0 on 2026-12-28,
was signed and then stopped: `finalize` could not make the kept copy, and published nothing. A release
of Signage cannot be finished as decision 5 is written. The practice run could not show it, because a
practice run never reaches `finalize`, and the tests' source file is a few bytes.

`finalize` also hid the reason. It said only that the branch could not be created.

## Decision

1. **The kept copy holds exactly two files:** the authorization bundle and the release manifest it
   signed. Everything else about it stays as ADR 0016 decided: one parentless commit on
   `release-authorization/v<version>`, made before anything is published, which only the release App can
   create and nobody can move or delete. A kept copy with any other file, or any other shape, is refused
   and never changed.
2. **A new run of a kept version publishes the kept manifest and authorization with the six files it
   built itself.** It does so only when the kept manifest says the same as its own of everything but the
   run and what that run found about `main`. That includes every file's name, SHA-256 and size, so the
   six files are the ones that were signed, byte for byte. Otherwise it publishes nothing.
3. **A file GitHub cannot take is found before anything is signed.** `seal`, which a practice run also
   runs, refuses a release file of 2 GiB or more, GitHub's limit for one, and a release manifest over
   100 MiB.
4. **A refused push says why.** When GitHub gives the reason as a code this tool knows, a file too large
   (GH001) or a ruleset (GH013), the refusal names it in the tool's own words. Nothing else of GitHub's
   answer is repeated.

## What is given up

The kept copy was also a second, durable copy of the six files, made in the moments between signing and
publishing. That copy is gone. What it means in each case:

- **A normal release loses nothing.** The published release is immutable and holds all six files, the
  manifest and the bundle.
- **`finalize` fails after signing.** Re-running that run's failed jobs finishes it, as before. They use
  the files the run built, which its artifacts hold for 90 days. GitHub allows a re-run for 30 days.
- **A later, new run has to finish it.** It must build the same six files again, byte for byte. That is
  not new: decision 5 already refused a new run whose own files differed from the kept ones, and it
  never took a file from the kept copy that the run had not built itself.
- **The build no longer gives the same bytes, and the signing run can no longer be re-run.** Before, a
  person could still have taken the signed files from the branch. Now, once the draft and the artifacts
  are gone too, nobody can, and that version can never be published. It is recorded `unavailable`
  (ADR 0016 decision 7) with the two files the kept copy holds, and the next version is released
  instead. No installation is affected, because the version was never published.

Nothing about trust changes. What an installer verifies, the one signature for each version, and the
rules that protect the kept copy are as they were. The two files alone say exactly what was signed, and
they are the two an `unavailable` record needs.

## Consequences

- The kept copy is a few kilobytes for each release. Keeping the six files would have added about 200 MB
  for each release to every full clone of this repository.
- The fake GitHub the release tests use refuses a push with a file over 100 MiB, as GitHub does, and the
  tests publish a release whose corresponding source is larger than that.
- 0.4.0 was signed at a commit whose `finalize` cannot keep it, so no re-run and no new run can finish
  it. It is recorded `unavailable`, and the same Signage is released as the next version.
- Signage has no kept copy of the old shape, so none is accepted.
- Ekklesia's shared release tool for modules has the same decision in it, and changes in Ekklesia's own
  repository.

## Alternatives considered

- **Keep the six files and get every one under 100 MiB.** Rejected: the corresponding source is as large
  as the third-party source the package needs. It would work only until the next library grows.
- **Split a large file into parts of less than 100 MiB.** Rejected: it adds a second format to write,
  read and check, and every release would still add its 200 MB to the repository for good.
- **Git LFS.** Rejected: a commit then holds only a pointer, and the file sits in storage that the
  repository's rulesets do not protect, with a quota of its own. The reason for the copy is that nobody
  can change or remove it.
- **Keep the files as another GitHub release.** Rejected: it would be a second release for each version,
  published before the version is, and a draft can be deleted by anyone with Write.
