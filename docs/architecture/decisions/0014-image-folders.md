# 0014: Image folders are metadata: a name, a membership, and nothing in storage

- Status: Accepted (the Folder filter in its UI paragraph is now a bar of buttons, see [0015](0015-no-pop-up-notices-a-number-box-for-slide-length-and-a-folder-bar.md))
- Date: 2026-10-23
- Related: [0007](0007-native-images.md) (native images are content-addressed and archived once)

## Context

A library of a few dozen images stops being findable by scrolling. Operators asked for folders that
persist across sessions and devices. A folder kept only in one browser would vanish on the next device,
so it has to be stored; and because an image is content-addressed (0007) and its objects are archived
under asset-scoped keys, a folder must not move or rewrite any of that.

## Decision

A folder is **organisation only**.

- **Data.** One new table, `signage_image_folders` (`id`, `name`, timestamps), and one new **nullable**
  column, `signage_image_assets.folder_id`, referencing it `ON DELETE SET NULL`, with an index.
  Folder names are unique ignoring case (`lower(name)`), at most 80 characters, at most 100 folders. It is
  migration `0001_image_folders`: additive, declared non-destructive, and it changes no existing row, so
  every existing image is simply "not in a folder". `0000_initial` is untouched and its pinned checksum
  is unchanged, which is what lets Core apply this over an installation already in use.
- **Membership.** An image is in at most one folder. It is not duplicated, its bytes, hash, display name
  and object keys are unchanged, and timelines refer to it by the same id as before, so filing an image
  can never change what a timeline plays.
- **Deleting a folder** files its images back to "not in a folder" (the foreign key's `SET NULL`) and
  never deletes an image; the dialog says so before it asks.
- **API.** `GET /image-folders` (`signage.view`) with image counts; `POST`, `PATCH` (rename) and
  `DELETE /image-folders[/:id]` and `PATCH /images/:id { folderId }` (`signage.assets.manage`, the same
  permission as renaming an image). `GET /images` returns each image's `folderId`.
- **UI.** Folders are invisible until the first is made. Then the library gains a Folder filter ("All",
  "Not in a folder", each folder with its count), New / Rename / Delete folder, and a Folder choice on
  each card; the Add images picker in a timeline gains the same filter. A picture uploaded while looking
  inside a folder is filed into it (a duplicate of one already in the library stays where it was).

## Not done

Nested folders, filing several pictures at once from the library (the per-card choice is one at a time),
and sharing a folder's contents with a timeline as a unit (a rotation over one folder). Each is additive
to this data model; none is needed for the library to stay findable.
