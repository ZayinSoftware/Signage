# 0008: Signage declares its Dashboard pages, and the host decides which one is showing

- Status: Accepted (in part superseded by [0011](0011-playback-landing-label-and-room-responsive-management-ui.md): the landing entry's label, the platform floor, and the desktop-only notice)
- Date: 2026-10-19
- Related: Ekklesia [ADR 0063](https://github.com/ZayinSoftware/Ekklesia) (manifest v9 navigation, module
  routes), [ADR 0068](https://github.com/ZayinSoftware/Ekklesia) (module-focused Dashboard navigation),
  [ADR 0061](https://github.com/ZayinSoftware/Ekklesia) (module Settings routes), [0006](0006-display-rendering-and-offline-continuation.md)

> **Update — manifest version 10 (Ekklesia Stage 2 plan, task 6).** Signage now declares manifest
> version 10, which Ekklesia reads from 0.2.10, with every permission and bucket classified `internal`.
> Its navigation, pages, and everything this ADR decides are unchanged: version 10 keeps version 9's
> `navigation` field as it is.

## Context

Through 0.1.5 the management UI drew its own tab strip — Playback, Timelines, Images, Displays,
Providers — inside a single page at `/signage`. Nothing about the selected tab was in the address, so
a refresh, a bookmark, and Back and Forward all returned to Playback, and the Dashboard showed a
navigation strip inside a module that the platform's own sidebar sat beside.

The platform now owns that job. Manifest v9 lets a module declare its icon and its primary pages;
the Dashboard draws them, once, as that module's own sidebar while the module is open
(`← Signage`, then its pages, then its Settings), gives each a real route, and tells the mounted
module where it is through `context.navigation`. A module may not bring a router or touch
`window.history` (Ekklesia ADR 0026, ADR 0063).

## Decision

### Signage is manifest v9 and declares four pages

`ekklesia.module.json` declares `manifestVersion: 9` and one `navigation` field:

| Page id | Label | Path | Screen |
| --- | --- | --- | --- |
| *(root)* | — | `/signage` | Playback |
| `timelines` | Timelines | `/signage/timelines` | Timelines |
| `images` | Images | `/signage/images` | Images |
| `displays` | Displays | `/signage/displays` | Channel groups and displays |
| `providers` | Providers | `/signage/providers` | Content providers |

The icon is the curated Lucide `monitor-play`. The screens are exactly the five tabs 0.1.5 had; no
screen is added, renamed, merged, or removed, and the labels are the tab labels people already know.
Signage declares no groups, categories, order across modules, or placement: grouping is the
administrator's (Ekklesia ADR 0067) and the platform's schema refuses anything else.

### The landing view is Playback, and is not a declared page

`/signage` renders Playback: the live operating view, the screen Signage has always opened on, and
the one a church volunteer needs on a Sunday. The platform keeps the root as the module's landing
view and forbids a page at its path, so Playback has exactly one address. The cost is that Playback
has no row of its own in the sidebar: the module's name in the header, which is the link to the
landing view and is highlighted at the root, is how it is reached. We did not add a "Playback" page
(a second address for one screen) or an "Overview" page (a screen Signage does not have).

### The host selects the screen; Signage renders it

`SignageDashboard` reads `context.navigation.location()` through `useSyncExternalStore` and renders
the screen for `location.page`. It holds no tab state, builds no address, and never touches
`window.location` or `window.history`.

- **One mounted module.** The platform keys the mounted module by identity, not path, so moving
  between pages never remounts `SignageDashboard`. Its shared resource cache (`src/ui/hooks.ts`)
  and its selected channel group therefore survive every move, as they did across tabs. Only the selected screen's panel is mounted at a time, as before.
- **Routes beneath a page.** The platform lets a module own routes under a declared page. Signage
  has no detail views, so a path such as `timelines/anything` is *respelled* with
  `navigate(page, { replace: true })`: the entry is corrected rather than added, so Back does not
  return to the odd address. Nothing is invented for it to show.
- **Activating a timeline** from Timelines opens the landing view with `navigate("")`, a new history
  entry, replacing the old `setTab("playback")`. Back returns to Timelines.
- **No `navigation`.** A host with no addressable pages (the physical display host, a standalone
  host) omits the member. Signage then shows its landing view and nothing else; it has no router to
  fall back on, and the Dashboard always supplies it.
- **Permissions are unchanged.** `signage.view` still gates the whole UI; a person without it sees
  the same *No access to Signage* state wherever they are.

### Settings stay the platform's

Signage's configuration is declared (`configuration` in the manifest) and edited in the platform's
`/settings/signage`. The 0.1.5 UI had no settings editor of its own to replace; it only *reads*
`GET /settings`. The Dashboard puts the module's Settings link last in the focused sidebar and
returns to the page it was opened from, so Signage renders no Settings link, back link, or
configuration screen.

### The display is untouched

The kiosk (`/display/signage`, `entrypoints.display`) is a different artifact with its own
`mount`. It never imports `src/ui/navigation.ts`, never reads `context.navigation`, and the platform's
display host does not supply it. A test mounts the built display artifact with a host that *does*
offer navigation and asserts it is never touched.

## Alternatives

- **Keep the tab strip and add pages beside it.** Rejected: two navigation systems, and the very
  duplication the platform's contract exists to end.
- **Declare Playback as a page and make the root a redirect.** Rejected by the platform: a page
  would have two addresses, and `/signage` would no longer be a landing view.
- **Make the root a small summary and declare Playback.** Rejected for this change: it invents a
  screen, and the brief for this migration is to move navigation, not to design content.
- **A router or `history.pushState` inside Signage.** Prohibited (Ekklesia ADR 0026).
- **Merge Displays and Providers, or drop Providers from the sidebar.** Rejected: it removes working
  management screens to tidy a list.

## Consequences

- **Requires Ekklesia 0.2.6.** A v9 manifest and `context.navigation` first shipped in the 0.2.6
  package train. `compatibility` and the `@ekklesia/*` ranges say so, so an older platform refuses this
  Signage rather than failing obscurely; installations still on 0.2.5 keep Signage 0.1.5.
- **Installed 0.1.5 is unaffected.** Its manifest is v8, which the platform keeps accepting beside v9;
  it has its landing view and Settings and needs no change. Moving to this Signage changes no
  permission, capability, setting, storage bucket, or table, only `manifestVersion`, `compatibility`,
  and the added `navigation`.
- **Addresses change.** Each page now has a URL that can be bookmarked. `/signage` is Playback, as the
  default tab was.
- **Test seams.** `tests/browser/support/fake-host.ts` provides a fake `navigation` built from the
  real manifest's pages, with a history for Back and Forward.

## Deferred

The shared-component migration of the screens themselves, loading and empty-state polish, phone and
tablet layouts (the desktop-only notice below 1024 px remains), and the move of display management
to the platform's Settings → Displays. A module-supplied label for the landing view (Ekklesia ADR
0068 defers it) would let Playback appear by name in the sidebar.
