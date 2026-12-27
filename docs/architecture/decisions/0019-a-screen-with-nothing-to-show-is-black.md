# 0019: A screen with nothing to show is black; the slate is for content that failed

- Status: Accepted
- Date: 2026-12-26
- Supersedes, in part: [0006](0006-display-rendering-and-offline-continuation.md) (when the slate is
  shown, and when the last good frame stays) and
  [0003](0003-timelines-slots-and-selection-scopes.md) (its consequence that a timeline that resolves
  to nothing shows the slate)
- Related: [0002](0002-content-provider-contract.md) (three answers, and why they stay three),
  [0005](0005-authoritative-playback.md), Signage issues #40 and #42, Ekklesia
  [ADR 0046](https://github.com/ZayinSoftware/Ekklesia) (branding belongs to the installation)

## Context

ADR 0006 shows the slate, colour bars and *Content unavailable*, whenever there is neither content nor
a good frame to keep. That was written for a failure. The same state is also an ordinary week: every
announcement passes its last day, or a Christmas timeline ends and nobody has picked the next one. It
happens by itself, at midnight, with nobody there, and on Sunday the lobby has what looks like a broken
television.

It was rarely seen, because the last slide stayed on the wall. That was wrong in its own way: the last
picture of the Christmas timeline stayed up in January. Once Signage took down what had ended (#40), the
bars took its place.

The maintainer decided on 2026-12-26: black now, and the church's logo later.

## Decision

### Nothing to show is black

When no timeline is playing, or everything in the playing one is over, taken down, or not due yet, the
screen is black, and whatever was up comes down at the end of its slide. The same holds without a
network, when that was the last thing the server said or once the timeline a screen goes on from is over.

A provider that answers `null` says "nothing right now", which is ordinary (ADR 0002). When every slot
says so, that is nothing to show.

### The slate is for content that failed

The slate keeps its look and its words, and appears only when something should be up, can't be, and there
is no good frame to keep: a slot's module failed or is gone and no other slot has anything, or this
screen can't draw the only slide it was given. While a module fails, a good frame that is still valid
stays, as ADR 0006 says. The same holds without a network.

### The server says which it is

A display can't tell the two apart from an empty answer, so the group's playback carries
`emptyBecause`: `nothing-now`, `content-failed`, or `null` while something is up or a new timeline is
still being asked. The last one keeps the frame, so changing timelines never flashes black. A change of
reason moves the group's revision, which is what makes screens ask.

The server does not store the reason: its first look after a restart finds it again. A screen does,
with everything else it goes on from without a network. A black screen then stays black and a slate stays
a slate until the server speaks again, because what played before is no longer an answer. Only a good
slide that stayed through a failure is gone on from.

## Consequences

- An empty screen is calm. It also looks like a screen that is switched off, so the Dashboard says that
  screens are black, and why.
- A rotation whose only module has nothing for a moment goes black for that moment, instead of keeping an
  item that the module no longer offers.
- A screen that restarts or loses its network goes on from what it was last told, black included. It
  stays black even if its timeline would have something again meanwhile, because only the server can ask.
- A screen that loses its network while something is up goes on with the items it has, and can still show
  one that its module has stopped offering since.
- The logo needs the platform first: a module's display has no way to read the installation's branding,
  and Signage does not keep a second logo of its own.

## Alternatives

- **Keep the slate.** Rejected: it says "broken" when nothing is.
- **Keep the last slide until something else comes.** Rejected: it shows what is over, for as long as
  nobody looks.
- **A picture for empty screens in Signage's own settings.** Rejected: the church's logo is already in
  its branding, and would have to be kept in two places.
- **Let the display guess from the timeline it holds.** Rejected: it can see that a window is over, but
  not whether a module failed or had nothing.
