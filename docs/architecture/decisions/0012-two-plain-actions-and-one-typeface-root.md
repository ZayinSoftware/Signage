# 0012: A timeline is edited with two plain actions, and everything Signage draws sits under one typeface root

- Status: Accepted (what it says about the toast region is narrowed by [0015](0015-no-pop-up-notices-a-number-box-for-slide-length-and-a-folder-bar.md): Signage no longer raises toasts)
- Date: 2026-10-23
- Related: [0011](0011-playback-landing-label-and-room-responsive-management-ui.md), Ekklesia ADR 0059
  (shared interaction primitives), ADR 0060 (themes), ADR 0040 (a module UI's isolated root)

## Context

Hands-on use of the 0.2.x management UI found two kinds of fault.

**A serif toast.** The success toast was drawn in Times New Roman. Measured in the browser, the Dashboard
document's own text is the browser default (`body`, the shell's root and `main` all compute to Times New
Roman), and a module's isolated root inherits nothing else. The shared elements do not set a typeface of
their own: they inherit it, and the one rule that gives a tree the design tokens' typeface, colour, size
and line height is `.ek-root` in `@ekklesia/ui`. Nothing in the Dashboard applies it (it appears in no
shipped source but its definition), and Signage had put `font-family` on `.signage-page` only. The toast
region is a sibling of that element, so it fell back to the browser's serif. It was never a toast
problem, and a per-toast font override would have left the dialog and any future floating element to
fail the same way.

**An editor that exposed the machinery.** Adding a picture took choosing a "content provider", then a
source, then a button per item; a rotation took two actions ("Add source", then "Add slot"); the page
named providers, sources, slots and revisions.

## Decision

### One root

Everything Signage renders, including the toast region and every dialog, is inside one `.ek-root`
element (`SignageRoot`). Typeface, colour, size and line height therefore come from the design tokens by
inheritance, once, in the way the shared package intends. `.signage-page` keeps only layout.

The token `typography.family-sans` is `system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif`: Roboto is
the fourth fallback and is not loaded as a web font, so what a person sees is their platform's UI font
(Roboto on Android and many Linux desktops). That is a platform design-token decision, not Signage's, and
is recorded in the Ekklesia issue filed with this change.

Every native `<select>` is replaced by the shared `SelectMenu` (rounded, themed, keyboard operable),
through one `SelectField` helper.

### Two actions in the editor

The timeline editor has **Add images** (the default, primary action) and **Add rotation**.

- **Add images** opens a dialog with the whole library: a name filter, a thumbnail grid, any number of
  pictures ticked in the order they should play, and "Add N images". Nothing is saved until Add is
  pressed. A picture already in the timeline is marked and may be chosen again to repeat it. What is
  *saved* (the ordered slide list on the page) and what is merely *available* (the dialog) are never on
  screen together.
- **Add rotation** is one action. It makes the rotation in this timeline (or reuses the one that is
  already there, so a second rotation slot is another turn of the same rotation, which is what ADR 0003
  means by "repeating a source") and gives it a slot. It is explained once, in plain words: one slot that
  shows a different picture from the whole library each time its turn comes round, so new images join in
  by themselves. Where there is more than one rotation to offer it asks which; today there is one.
- A slide shows a picture, its name, how long it is shown (a short list of sensible lengths; any other
  length already saved is kept and offered), On/Off, Up/Down and Remove. The words "provider", "source"
  and "content key" are not on the page.
- A timeline can be renamed, and **New timeline** is a one-question dialog that opens the timeline it
  creates, instead of a form that sits on the page.

No stored data changes and nothing is converted: pinned items are still pinned-item slots, a rotation is
still a provider-source slot, and every existing timeline opens exactly as it was.

### The library

Every image card has the same three parts at the same sizes: a fixed 16:9 frame that letterboxes the
picture (never cropping or stretching it), a one-line name (ellipsis, full name on hover), and two equal
actions pinned to the bottom. The library can be found by name and ordered newest, oldest, A to Z or Z to A.

### Shared-element limits worked around, not hidden

The shared `Dialog` has a width limit but no height limit, so a long list would run off a short window;
Signage's wide dialog gives its middle part the scroll and keeps the heading and buttons in view. The
shared `Field` is a one-column grid sized to its widest child, so a select with a long choice stretched a
narrow card; Signage gives fields one shrinkable column. Both are reported to Ekklesia rather than
copied into more places here.
