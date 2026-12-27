# 0018: Another module's pictures are named by it, and fetched and kept by Signage

- Status: Accepted on the maintainer's approval of the pull request that adds it
- Date: 2026-12-26
- Extends: [0002](0002-content-provider-contract.md) (the content provider contract, now 1.1.0)
- Related: [0006](0006-display-rendering-and-offline-continuation.md) (offline continuation),
  [0007](0007-native-images.md), Ekklesia ADR 0031 (direct object delivery), Ekklesia ADR 0041
  (browser contributions)

## Context

Contract 1.0.0 carries words only. A provider's payload is JSON of at most 32 KiB, and its renderer
may not reach the network, so a slide from another module cannot show a picture (issue #31). The first
such module, Announcements, needs one or more pictures on most of its slides.

Each short way round breaks something:

- **An address in the payload.** The platform's read addresses are signed and stop working after a
  while. Signage stores payloads and replays them, online and offline, so the address would be dead
  when it is needed. It would also put a working address for private bytes in Signage's database.
- **The bytes in the payload.** 32 KiB is far too small, and every state a display fetches would carry
  every picture again.
- **Signage reads the other module's bucket.** The platform gives a module its own buckets only, and
  that is right.

## Decision

A provider **names** its pictures. Signage asks it for an address when a display needs one, and the
display fetches the bytes, keeps them, and hands them to the renderer.

1. **A resolution may carry `pictures`**: at most four, each `{ key, revision, width, height }`. `key`
   is the provider's own name for the picture. `key` and `revision` together always mean the same
   bytes, across every item of that provider. A payload refers to a picture by its key, so one list
   serves every audience variant.
2. **A registration may carry `readPicture({ itemId, key, revision })`.** It returns `{ url }`, or
   `null` when it has no such picture now. What the platform's `createReadUrl` returns can be passed on
   as it is. A provider whose resolution carries pictures must have it, or the resolution is refused.
3. **Signage stores the names, never an address.** `signage_selections` gains a nullable column,
   `pictures`. Migration `0002_selection_pictures_and_label` adds it with the column of decision 8. It is
   additive and changes no existing row.
4. **An address is made for each answer to a display.** Building a display's state asks the provider for
   each picture of the current and recent selections, once per picture. The call has the same deadline
   and the same validation as every provider call. Only `http` and `https` addresses are passed on.
   Anyone who may read a display's state may already read its payloads, so no new permission is needed.
   A module returns an address only for a picture it is content to have on a public wall.
5. **The display keeps the bytes** in the same media cache as Signage's own images, under the provider,
   the key, and the revision. A new address for the same picture is not a new download. Pictures of the
   slides that come next are fetched ahead, and a picture no recent slide uses is removed, after the new
   state is usable (0006).
   A picture is fetched once at a time, whoever asks for it, and a download that takes two minutes is
   given up. Removing never touches what the newest state needs, or what the display would resume from.
6. **The renderer receives `pictures`**, a map from key to `{ url, width, height }`, in renderer input
   1.1.0. `url` is normally the display's own copy, so it works with no network. When a display cannot
   keep a copy, it is the address itself, as for Signage's own images.
7. **A missing or slow picture never takes the slide down.** A slide waits at most three seconds for
   pictures the display does not have yet. One that is still missing is absent from the map, and the
   renderer decides what the slide looks like without it. When a later state finds it there, the input's
   `generation` changes and the mounted renderer is updated in place.
8. **A provider and its items may have names for people.** A registration may carry `displayName`, and a
   resolution may carry `label`, such as an announcement's title. Until now the Dashboard could only show
   their ids (issues #32 and #38). The label is stored with the selection, in the nullable column
   `item_label`, so what played last week keeps its name. Neither is ever sent to a display.

Both capabilities, `signage.content-providers` and `signage.slide-renderer`, become 1.1.0. Everything
new is optional. A provider and a renderer written against 1.0.0 work unchanged.

## Consequences

- A slide with pictures costs the display one download for each picture, whatever number of slides
  share it, and Signage's server never handles the bytes.
- Signage is still a consumer of what a provider offers. It learns no object key, holds no credential
  for another module's storage, and cannot list another module's pictures.
- A provider that does not answer in time costs a display's state at most one provider deadline: the
  calls run side by side. The state still arrives, without that provider's addresses, and a display that
  already has the pictures shows them.
- A picture stays in a display's cache until no recent selection uses it, even if the provider has
  deleted it. That is the same as for a payload, and it is what makes offline continuation possible.
  Withdrawing the item takes the slide down.
- Going back to a Signage release before this one is safe for the data: the older code never reads the
  new columns.

## Alternatives

- **Copy each picture into Signage's own library.** Rejected: two owners of one file, and Signage would
  have to notice every change and every deletion.
- **Let a renderer fetch for itself.** Rejected: it would need an address, a credential, or an API
  client in the browser, and its own offline cache. 0002 and Ekklesia ADR 0041 keep all of that out of a
  renderer on purpose.
- **A route in Signage that passes the bytes through.** Rejected: the platform delivers objects directly
  so that no module's server carries them.
- **More than four pictures.** Not now. A display keeps every picture of its 24 recent selections, so the
  limit is what bounds its storage. Raising it later breaks no provider.
