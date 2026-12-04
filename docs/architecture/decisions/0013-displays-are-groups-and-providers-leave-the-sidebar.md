# 0013: Displays are organised around playback groups, and Providers leaves the sidebar

- Status: Accepted
- Date: 2026-10-23
- Supersedes, in part: [0011](0011-playback-landing-label-and-room-responsive-management-ui.md) (its
  navigation table: Providers is no longer a sidebar entry) and [0008](0008-dashboard-pages-are-declared-and-the-host-selects-them.md)
  (its pairing wording)
- Related: Ekklesia issue #129 (a module cannot read a display's platform name), ADR 0003 and ADR 0004
  (playback groups and audiences)

## Context

Hands-on use of the Displays page found that the three-step "Pair a display" instructions took a sixth of
a desktop page and more than half a phone's first screen, duplicated what the platform's Settings →
Displays already says, and stayed there after every screen was paired. The rest of the page led with
"audiences" and "content keys", which are how a content *provider* serves one slide in several versions;
Signage's own images look the same for every audience, so a church using only images was asked to
understand something it cannot use. Separately, "Providers" was a sidebar page for a list with one entry.

## Decision

### Who owns what

The **platform** owns pairing, a screen's physical identity, its name and its general status
(Settings → Displays). **Signage** owns what a screen plays: which playback group it is in and which
timeline that group is playing.

### The Displays page

- The pairing instructions are gone. **Add display** is a link to the platform's `/settings/displays`.
  Signage keeps no copy of the steps. Opened from a module the link is an ordinary navigation, so it
  loads the Dashboard afresh; a link that stays in the same page, and returns to Signage, needs a
  platform capability the module SDK does not offer yet (recorded in the Ekklesia issue filed with this).
- The page is a list of **groups**. A group is a set of screens that play the same timeline together, at
  the same moment; Main always exists and cannot be deleted; another group is for screens that should
  run their own loop. Each group says which timeline it is playing and lists its screens.
- A screen shows its status (online or offline and when it was last seen), a **Plays in group** choice
  that moves it in one step onto that group's default channel, **Preview** (the group's live output, drawn
  by the display's own renderer, in a dialog), and an optional **Label**.
- **A platform-named screen is not called unnamed.** Signage is told only an opaque device identifier, so
  it cannot show the platform's name (Ekklesia #129). A screen nobody has labelled here is shown as
  "Paired screen", says its name lives in Settings → Displays, and carries the last four characters of its
  identifier so two of them can be told apart. The label Signage already stored for a screen (0.2.0
  roster) remains, and can be changed with Label, but it is not asked for and not required. Signage does
  not grow a second, authoritative naming system.
- Status is only what the screen reported. The green "N cached / offline ready" badge is gone: it was
  green for a screen holding nothing (Signage issue #19). A count of pictures held on the screen is shown
  as a plain fact, and only when it is above zero. A screen's last fault is said in words.
- An empty state ("No displays yet", with the same link) appears only when there are no screens at all.

### Audiences are kept, not shown

Audiences and content keys are collapsed under **Advanced: audiences**, closed until someone opens it and
open by itself when any group already has an audience. Everything that could be done before can still be
done there: add and remove an audience (the content key is derived from its name, and can be overridden),
and choose which audience a screen plays. A screen on a non-default audience shows it as a small badge in
its group. The data, the API and the provider contract are unchanged.

### Providers

`providers` is removed from the manifest's `navigation.pages` (its route no longer exists in the
Dashboard: a bookmark to `/signage/providers` is the host's "Page not found"). The provider registry,
health reporting, the renderer check and the capability `signage.content-providers` are untouched.
Provider health is a **Diagnostics: content sources** section at the foot of Displays, closed, and it asks
the server nothing until opened.

## Consequences

- Fewer things to understand on the first visit: Main, any extra groups, and the screens in them.
- A screen on a non-default audience is still a member of its group; moving it to another group puts it
  on that group's default audience.
- The Core dependency is documented, not worked around: Ekklesia #129 for the screen's name, and a
  capability to navigate to platform Settings without a page load.
