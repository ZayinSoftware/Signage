# Signage architecture decision records

These record the durable choices behind Signage itself. Ekklesia's own ADRs remain authoritative for
everything the platform owns — manifests, capabilities, permissions, storage, realtime, browser
artifacts, contributions, and request bodies — and are never restated here.

- Filenames use a four-digit sequence followed by a short kebab-case title.
- Status is `Proposed`, `Accepted`, `Superseded`, or `Rejected`.
- Accepted ADRs are immutable except for status and cross-reference corrections.
- A changed decision receives a new ADR that links to and supersedes the old one.

## Index

- [0001: Signage owns timing; a provider owns content](0001-signage-owns-timing-providers-own-content.md) — Accepted
- [0002: The content-provider contract, and what it deliberately cannot express](0002-content-provider-contract.md) — Accepted
- [0003: Timelines are ordered patterns; a source instance is a selection scope](0003-timelines-slots-and-selection-scopes.md) — Accepted (superseded in part by 0019)
- [0004: A channel group is one clock; an audience channel is one rendering of it](0004-channel-groups-and-one-clock.md) — Accepted
- [0005: Playback is absolute instants reconciled forward, never a countdown](0005-authoritative-playback.md) — Accepted
- [0006: Two permanent layers, real readiness, and an offline continuation that never becomes authority](0006-display-rendering-and-offline-continuation.md) — Accepted (superseded in part by 0019)
- [0007: A native image is content-addressed, archived once, and never baked](0007-native-images.md) — Accepted
- [0008: Signage declares its Dashboard pages, and the host decides which one is showing](0008-dashboard-pages-are-declared-and-the-host-selects-them.md) — Accepted
- [0009: A release is one workflow, and the version lives only in the release commit](0009-one-workflow-releases.md) — Accepted (superseded in part by 0010 and 0016)
- [0010: Released versions come from release tags and published releases; main states 0.0.0-development](0010-versions-come-from-releases-not-main.md) — Accepted
- [0011: The landing entry is called Playback, and the management UI adapts to the room it has](0011-playback-landing-label-and-room-responsive-management-ui.md) — Accepted
- [0012: A timeline is edited with two plain actions, and everything Signage draws sits under one typeface root](0012-two-plain-actions-and-one-typeface-root.md) — Accepted
- [0013: Displays are organised around playback groups, and Providers leaves the sidebar](0013-displays-are-groups-and-providers-leave-the-sidebar.md) — Accepted
- [0014: Image folders are metadata: a name, a membership, and nothing in storage](0014-image-folders.md) — Accepted
- [0015: No pop-up notices, a number box for a slide's length, a card that does not move, and a folder bar](0015-no-pop-up-notices-a-number-box-for-slide-length-and-a-folder-bar.md) — Accepted
- [0016: Releases on GitHub, with Signage's own release App and a signed release authorization](0016-github-native-releases-with-a-signed-release-authorization.md) — Accepted (supersedes 0009 in part; amended by 0017 and 0020)
- [0017: `verify` checks the draft through what `record` read back](0017-verify-reads-the-draft-through-records-read-back.md) — Accepted (amends 0016)
- [0018: Another module's pictures are named by it, and fetched and kept by Signage](0018-another-modules-pictures-are-named-by-it-and-fetched-by-signage.md) — Accepted (extends 0002)
- [0019: A screen with nothing to show is black; the slate is for content that failed](0019-a-screen-with-nothing-to-show-is-black.md) — Accepted (supersedes 0003 and 0006 in part)
- [0020: The kept copy is the authorization and the release manifest it signed](0020-the-kept-copy-is-the-authorization-and-the-manifest-it-signed.md) — Accepted (amends 0016)
