# 0015: No pop-up notices, a number box for a slide's length, a card that does not move, and a folder bar

- Status: Accepted
- Date: 2026-10-24
- Related: [0012](0012-two-plain-actions-and-one-typeface-root.md) (the typeface root; its toast
  reasoning is narrowed here), [0014](0014-image-folders.md) (its Folder filter becomes a bar), Ekklesia
  DESIGN.md §7.4 (a toast is for a confirmation the page does not already make), Ekklesia issue #130
  (no app-level typography), and the Core issue filed with this change (toast placement, popup lists)

## Context

Hands-on use of the review deployment (Core 0.2.8, Signage `23009cb`) found four things still wrong.
Each was measured in a real browser at 320, 390, 820 and 1440 px, light and dark, before it was changed.

1. **Toasts.** "Moved to bob" appeared in a box that did not look like the rest of the Dashboard. The
   shared `ToastProvider` fixes its own region: `position: fixed; top: 16px; left: 50%; width: 28rem`,
   centred on the *viewport*, not the content column, with no size or placement input. On a phone it
   sits over the Dashboard's own top bar and menu button; on a desktop it floats over the page header.
   Its type is whatever the isolated module root provides, and the Dashboard's own shell text is the
   browser's serif (Ekklesia #130). None of that is Signage's to change, and a per-toast override would
   only have hidden it for one element. Signage's toasts also told the eyes nothing they did not already
   see: a screen that moved is in its new group, a renamed picture shows its new name.
2. **Slide length.** The shared `SelectMenu` offered "Default (7s)" and "7s" side by side (one a choice
   not to set a length, one a length that happens to equal the default), opened a list capped at 16 rem
   with its own scrollbar inside the editor's scrollbar inside the page's, did not flip near the bottom
   of the viewport, and was clipped by the scrolling shell.
3. **Renaming a picture.** The name's one-line paragraph was replaced by a labelled field and a hint, so
   the card grew about 43 px and every card after it in the row, and the rows below, moved.
4. **Folders.** The way to make the first folder was a quiet text button in a strip under the filters, and
   an existing folder was one entry in a dropdown, so nothing said that folders existed or which view was
   open.

## Decision

- **No pop-up notices in Signage.** A result is shown where it happened, and said to assistive technology
  by one visually hidden polite status region (`AnnounceProvider` in `src/ui/status.tsx`, a `role="status"`
  element, `aria-atomic`, emptied before it is set so a repeated sentence is heard again). Something the
  page cannot show by itself gets an inline notice in the page, as "Made “X (copy)”. It is in your list
  of timelines, above." does. A failure is still an inline `role="alert"` notice beside the action. If
  Core later ships a toast that is placed relative to the shell and typed from the design tokens, a
  confirmation that adds something beyond what the page shows can use it; nothing here is one.
- **A slide's length is a number box.** Empty means "follow the default" (`durationOverrideMs: null`) and
  shows the default as its placeholder and "s, the default" after it; a number is an explicit length in
  seconds, whatever the default is, so an explicit 7 and "default (7)" stay different things and both are
  expressible. Enter or leaving the box saves, Escape puts back what was saved, and "Use default" appears
  only while a length is set. Entries outside 1 second to 60 minutes are refused with a sentence before
  any request. The box is a plain input, so there is no popup to scroll, flip or clip. In the wide layout
  it reserves one width so changing between default and explicit never re-wraps the row. The playback
  semantics and the server's 1000–3,600,000 ms range are unchanged.
- **A picture's name has a reserved row.** The card's title row is as tall as the input; the detail line
  below it is the same element before, during and after renaming and carries the instruction or the
  refusal ("A picture needs a name.", the server's message). Nothing is added or removed, so the card and
  its neighbours do not move. Enter saves, Escape cancels, and the whole name is always editable.
- **Folders are a bar.** **+ New folder** is a secondary shared Button in the library's header beside the
  primary Add images. Once a folder exists, a row of shared Buttons shows **All images**, **Not in a
  folder** and each folder, each with its count and `aria-pressed`, and a heading names the open view with
  its count (and "n of N images shown" when narrowed); Rename folder and Delete folder sit on that
  heading only while a real folder is open. With no folders, one sentence says they exist. The data model,
  the API and the per-card Folder choice are unchanged.

## Consequences

- Core dependencies stay open: a shell-aware, token-typed toast; `SelectMenu` that flips and does not
  nest scrollbars; the app-level typeface of #130. Signage no longer depends on any of them for these
  screens.
- A phone shows "Use default" on its own line while a length is set, so that one row is taller then. Only
  the wide layout holds its height constant.
- The "success" pop-up is gone, not hidden: there is nothing to turn back on.
