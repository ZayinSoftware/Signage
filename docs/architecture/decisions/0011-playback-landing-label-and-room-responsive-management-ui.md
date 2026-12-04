# 0011: The landing entry is called Playback, and the management UI adapts to the room it has

- Status: Accepted (its navigation table is in part superseded by [0013](0013-displays-are-groups-and-providers-leave-the-sidebar.md): Providers is no longer a sidebar entry)
- Date: 2026-10-22
- Supersedes, in part: [0008](0008-dashboard-pages-are-declared-and-the-host-selects-them.md) (its
  statement that the landing entry carries the module's name, its "Requires Ekklesia 0.2.6", and its
  deferral of phone and tablet layouts)
- Related: Ekklesia ADR 0069 (landing entry, optional entry icons, single-page modules), ADR 0068
  (module-focused Dashboard navigation), ADR 0059 (shared interaction primitives), ADR 0060 (light,
  dark, and system themes)

## Context

Signage 0.2.0 declared its pages under manifest v9. Ekklesia 0.2.0's Dashboard then drew the entry that
opens `/signage` as **"Signage"**, the same word as the header above it, because a manifest could not
say what its landing view was. Ekklesia 0.2.8 added three optional `navigation` fields: `landingLabel`,
`landingIcon`, and a per-page `icon` (ADR 0069).

Separately, the management UI was a desktop screen. Below 1024 px every page was replaced by "Signage
needs a desktop screen", although the common jobs — seeing what is on, switching a timeline, looking at
the image library, checking a display — are things a person does with a phone in the room where the
screens are.

## Decision

### Navigation

`ekklesia.module.json` declares, in addition to ADR 0008's pages:

| Entry | Label | Icon |
| --- | --- | --- |
| landing (`/signage`) | Playback (`landingLabel`) | `play` (`landingIcon`) |
| `timelines` | Timelines | `clock` |
| `images` | Images | `image` |
| `displays` | Displays | `tv` |
| `providers` | Providers | `plug` |

Every icon is in Core's curated registry (`MODULE_NAVIGATION_ICONS`), and every entry has one, so the
labels line up (ADR 0069's naming convention). Routes, page ids, and the rule that Playback is the
root and never a declared page are unchanged. The header ("← Signage") stays plain text; Signage draws
no navigation of its own.

The landing label and the entry icons need Ekklesia 0.2.8 or newer: Ekklesia 0.2.6's strict manifest
parser refuses `landingLabel`, `landingIcon`, and `pages[].icon` ("Unrecognized key"), and no 0.2.7
package exists. Signage's platform range is already `>=0.2.10 <0.3.0`, because manifest version 10
(platform ADR 0078, adopted in Signage #34) is first read by Ekklesia 0.2.10, so this decision adds no
floor of its own. There is no manifest version bump: ADR 0069 added the fields to version 9, and version
10 keeps them.

### One layout that adapts to its container

The "needs a desktop screen" gate is removed. The management UI is one layout whose breakpoints are
**container queries on the page element**, not media queries, because the room a page has depends on
the Dashboard's sidebar (open, collapsed to a rail, or a drawer) as much as on the window.

- Wide: Playback shows operation and preview side by side; the display roster is three columns.
- Medium: the roster and forms are one column.
- Narrow (a phone): one column, touch-height controls, rows that were table columns become stacked
  cards (timelines, slides in a timeline, providers), forms stack their button under the field.

Nothing about the editor is withheld on a phone: it uses the same buttons, and reordering is by Up and
Down, which work by touch. The display artifact (the kiosk renderer) is a separate stylesheet and is
untouched.

### Plain language and shared elements

Each page has its own heading and one-sentence description (the sidebar names the same pages), and
internal vocabulary is kept out of the primary surface: Playback names the image on screen instead of
its identifier, Providers lists "Signage images" rather than `signage.native-images`, and refusals are
explained in words an operator can act on (a failed request never shows a status or a URL). Significant
destructive actions (deleting a timeline or a channel group) use the shared `ConfirmationDialog`;
moderate ones keep the two-step in-place confirmation. Success is confirmed with the shared toast.

## Consequences

- **No new platform floor.** The fields need Ekklesia 0.2.8, and Signage already requires 0.2.10 for
  manifest version 10, so `ekklesia.module.json`, `package.json`, and `ci/platform.env` keep main's
  ranges and harness pins.
- **Tests hold the manifest to the platform's contract.** `tests/manifest.test.ts` parses the manifest
  with the released SDK, pins the compatibility floor, requires an icon on every entry from the
  curated registry, and rejects an icon the Dashboard cannot draw.
- **Behaviour that did not change:** every route and permission, playback and scheduling, the
  timeline engine, native images, offline cache, crossfade, blackout, kiosk rendering, and channel
  assignments.

## Deferred

Display pairing and naming stay as ADR 0008 and `CLAUDE.md` describe (transitional, until the
platform's Settings → Displays is the one roster). A paired display does not yet carry the platform's
name into Signage's roster: the host gives a module only an opaque device identifier, so a new display
appears as "New display" and is flagged "Needs a name" until someone renames it here.
