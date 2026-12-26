# Signage

> [!WARNING]
> **Signage is a pre-release module for Ekklesia, under active development.** It is not yet ready for general production deployment. Interfaces, data formats and installation steps may change between releases without a migration path. Do not rely on it for data you cannot afford to lose.
>
> **Security issues:** please report them privately; see [SECURITY.md](SECURITY.md). Do not open public issues for vulnerabilities.

Ekklesia's visual programming, timeline, synchronization, and display-delivery module.

Signage decides **what is on a screen, when, and on which screens together**. It natively supports
static images; every other kind of content reaches a screen because another Ekklesia module
registered a content provider and contributed a live React renderer for it. Signage never learns what
an announcement, a Bible passage, or a trivia question is.

This repository is a standalone, independently versioned Ekklesia module package. It is not a fork of
Ekklesia and vendors none of its SDKs.

- Module id: `signage`
- Package: `@ekklesia/signage`
- Manifest version: 10, with the Module Database ABI v1 (`database: { abi: 1 }`)

## Status

Signage is feature-complete for its declared scope, and has run in production since
0.1.1. What exists today:

- The module package, manifest (v10), four capabilities, six permissions, ten operator settings, and
  one logical storage bucket.
- Twelve tables and three migrations (the initial schema, image folders, and a selection's pictures and
  name), all declared non-destructive.
- Native image ingest: one image per streamed request, 25 MiB, content-addressed, with display and
  thumbnail renditions and temporary object keys removed after any unsuccessful upload.
- The content provider contract (1.1.0) and registry, a bounded and sanitized call path, and
  Signage's own built-in image provider registered through that same capability. Another module's slides
  can carry pictures, which each display fetches once and keeps (ADR 0018).
- Timelines, provider source slots, pinned slots, channel groups, synchronized audience channels,
  authoritative playback with absolute instants, activation and scheduling, and viewer
  registration, assignment, heartbeat, and health.
- A management-UI artifact and a full-viewport display artifact, both built through the canonical
  Ekklesia module UI pipeline and mounted through the platform's browser ABI.
- Two permanent scene layers with a crossfade that never fades the outgoing slide, provider
  renderers mounted as browser contributions, the built-in "Content unavailable" slate, deliberate
  blackout, and offline continuation from this display's own persisted state.

No cutover from the legacy Announcements container has happened or is planned by this repository.
Video, audio, MQTT, Home Assistant, Companion, and a notification outbox are out of scope; so is
any content module — Signage ships with no announcements, scripture, or trivia, and cannot render
any until one is installed.

### Offline cold start is not yet possible

A display that is **already mounted** keeps playing with no network: its schedule, playback state,
provider payloads, and media are Signage's own, persisted by this module in IndexedDB and Cache
Storage. Core's service worker caches module *code*, not Signage domain data.

A display that is **restarted while Ekklesia is completely unreachable** cannot mount Signage at all.
Mounting requires an authenticated module descriptor, and Core does not yet cache one. True offline
cold start depends on a Core-provided authorized offline display descriptor or lease; until that
exists, this module does not claim it. See ADR 0006.

## Developing Signage

Signage builds and tests on its own. You need no Ekklesia checkout and no Ekklesia account:

- **Node.js** in the range `engines.node` declares (`>=24.11.0 <25`); `.node-version` names the
  version CI uses.
- **pnpm** at the version `packageManager` pins, through Corepack (`corepack enable`).

```bash
git clone <this repository> signage
cd signage
corepack enable
pnpm install --frozen-lockfile
```

Ekklesia's module-development packages (`@ekklesia/module-sdk`, `@ekklesia/module-database`,
`@ekklesia/module-ui-sdk`, `@ekklesia/ui`, `@ekklesia/design-tokens`, `@ekklesia/module-ui-build`,
`@ekklesia/module-pack`, `@ekklesia/typescript-config`) come from Ekklesia's public package registry.
The committed `.npmrc` points the `@ekklesia` scope at it, and reading it needs **no token** and no
login (platform ADRs 0053 and 0054); never add a credential to that file. Everything else comes from
the public npm registry. `package.json` takes the Ekklesia packages as `^0.2.10` ranges, except
`@ekklesia/module-pack`, which is pinned exactly; `pnpm-lock.yaml` pins every package's exact version
and integrity, so always install with `--frozen-lockfile` unless you mean to change a dependency.

**Temporarily (#14),** npm has no `@ekklesia/*` release yet, so `pnpm install` cannot fetch them.
Until Ekklesia's first release made on GitHub is there, `bash ci/install-from-core-source.sh` installs
instead: it builds those packages from Ekklesia's public source at the commit `ci/platform-main.env`
pins and installs them in place of 0.2.10, exactly as CI does, publishing nothing. It leaves
`pnpm-lock.yaml` naming the built packages' integrity; `git checkout -- pnpm-lock.yaml` undoes that.

`pnpm-workspace.yaml` holds this repository's own pnpm settings: it allows esbuild's install script,
exempts exactly the Ekklesia package train in the lockfile from pnpm's minimum release age, and keeps
one narrowly scoped advisory override. It does not make Signage part of any other workspace.

Signage requires **Ekklesia 0.2.10 or newer, before 0.3.0** (`compatibility.platform` `>=0.2.10 <0.3.0`):
manifest version 10, which Ekklesia reads from 0.2.10 (0.2.9 and older refuse the package), and the
Module Database ABI v1 (platform ADR 0050). Its range stops before 0.3.0 until Signage has been tested on
that line (platform #153). `compatibility.moduleSdk` (`>=0.2.6 <0.3.0`) is the oldest Module SDK whose
API Signage's code uses.

Manifest version 10 classifies every permission and storage bucket (platform ADR 0078). All six of
Signage's permissions and its `native-images` bucket are `internal`: church schedules and announcement
images, with nothing protected. Signage declares no scopes, implications, role templates, or account or
audit requests, so every existing grant means exactly what it meant under manifest 9. CI proves the
package against every Ekklesia its range claims: the minimum release by its tag (`ci/platform.env`) and
Ekklesia `main` at a pinned commit (`ci/platform-main.env`). Until Ekklesia's first release made on
GitHub (#14), only the `main` leg runs: the 0.2.10 tag is not in Ekklesia's GitHub repository.
It reaches PostgreSQL only through the ABI v1 executor the platform hands it, with its own Drizzle
tables and the module-side adapter from `@ekklesia/module-database/drizzle`. Core receives SQL text,
bound values, and plain schema metadata, never a Drizzle object.

### Commands

```bash
pnpm lint        # Biome, with this repository's biome.json
pnpm typecheck   # node, browser, and browser-test projects
pnpm test        # unit, browser-artifact, and display contract tests (vitest.config.ts)
pnpm build       # tsc, then the canonical module UI build of the primary and display artifacts
pnpm validate    # after build: the built package and its migrations, as the platform reads them
```

CI runs exactly these, from a clean checkout.

`pnpm validate` uses only the published SDK parsers. It cannot check what only an Ekklesia
installation knows: compatibility with that installation, other installed modules' capabilities and
dependencies, or a migration's checksum against a database's applied history. Ekklesia checks those
when Signage is installed.

Never run a migration against a persistent database while developing this module. Signage reads no
environment variable, constructs no database client, configures no object storage, hardcodes no
Ekklesia URL, opens no socket of its own, and applies no migration: every one of those reaches it
through the host.

### Releasing

A release is one manually started workflow, **Release Signage**, run by a listed maintainer: it sets the
version in the release commit, proves and packages that commit, signs Ekklesia's release authorization
of it, which every Ekklesia installer verifies, and tags and publishes it. There is no version-bump pull
request and nothing follows a release: `main` always states `0.0.0-development` (ADR 0010). See
[docs/releasing.md](docs/releasing.md).

### Changing the schema

```bash
pnpm migration:generate   # drizzle-kit, into drizzle/
```

`tests/schema.test.ts` pins the checksum of each generated SQL file, so a regenerated migration fails the
suite until the pin is updated deliberately; a shipped migration is never edited, a change is a new one.
`drizzle/meta/_ekklesia.json` declares each migration non-destructive: `tests/schema.test.ts` asserts it, and Ekklesia's own migration validation enforces
it when Signage is packaged and installed.

### Verifying what only a browser can show

Automated DOM assertions cannot prove a crossfade, a letterboxed image, or a slate. Those are
verified by driving the **built** artifacts in a real Chromium against a stub host and reading the
frames: native fill, both letterboxed fits, a contributed renderer, a frozen mid-crossfade composite,
the slate, a blackout, the offline indicator, and every management page at desktop, tablet, and phone widths. The
harness is deliberately not committed — it stubs a host and would rot into a second, wrong
description of the platform ABI.

## Dashboard navigation

Signage draws **no navigation of its own**. It declares its pages in `ekklesia.module.json` (navigation,
introduced by manifest version 9, platform ADR 0063) and the Dashboard shows them as Signage's own sidebar (`← Signage`, the pages, then
the module's Settings; platform ADR 0068). Each page is a real address, so refresh, bookmarks, and Back and
Forward work.

| Address | Sidebar | Icon | Shows |
| --- | --- | --- | --- |
| `/signage` | Playback (`landingLabel`) | `play` | Playback, the live view (the landing view; never a declared page) |
| `/signage/timelines` | Timelines | `clock` | Saved timelines, their slots, and activation |
| `/signage/images` | Images | `image` | Native images |
| `/signage/displays` | Displays | `tv` | Playback groups and the screens in them (audiences and content-source health are collapsed sections) |

The module's own icon is Lucide `monitor-play`; every icon is from the platform's curated registry. Which screen shows is the host's call: `SignageDashboard` reads
`context.navigation` and renders the matching screen, and moving between pages never remounts it. Signage
keeps no router and never touches `window.history`. Settings are the platform's `/settings/signage`; Signage
has no configuration screen of its own. The physical display (`/display/signage`) is a separate artifact
and receives no navigation. The decision and its alternatives are in
[ADR 0008](docs/architecture/decisions/0008-dashboard-pages-are-declared-and-the-host-selects-them.md)
and [ADR 0011](docs/architecture/decisions/0011-playback-landing-label-and-room-responsive-management-ui.md).

## What Signage owns, and what providers own

| Signage owns | A content provider owns |
| --- | --- |
| Native image assets and their renditions | Its own domain content and tables |
| Saved timelines, repeating patterns, and slots | Which of its content is available now |
| Channel groups and synchronized audience channels | Selecting the next item from one of its sources |
| Slot timing and authoritative playback | Repeat and no-repeat policy |
| Timeline activation and scheduling | Audience-specific variants and fallback |
| Viewer registration, assignment, heartbeat, health | Its own live React presentation |
| Transitions, offline continuation, playback controls | Dynamic change within one slide |
| The management and display UI | Its own internal multi-stage behaviour |

## Displays today, and what Stage 1 changes

Displays are platform-owned. A screen shows its pairing code and an administrator adds it in the
platform's **Settings → Displays**; the Displays page links there (ADR 0013). Signage keeps its own roster
of the screens that have checked in, which is what lets it say which playback group each is in and which
timeline that group is playing, and whether it is online. A running display follows its group as soon as
an administrator changes it, and a revoked display returns to its pairing code. Entries for screens that
are offline (a retired television, a test tab) can be removed from the roster. The platform's own name for
a screen is not available to a module yet (Ekklesia issue #129), so a screen is shown as "Paired screen"
until it is given a label in Signage.

The product roadmap moves pairing and the one global display name to the platform's
**Settings → Displays** in Stage 1; Signage will then select an existing display instead of naming its
own. Until then, existing paired displays, their viewer identities, cached content, and assignments are
preserved across every Signage upgrade.

The management screens adapt to the room the Dashboard gives them, from a phone to a wide desktop, in
light and dark themes (ADR 0011). The kiosk display is a separate artifact and is unaffected.

## Licence and scope

Deployment, the module store, a theme editor, video and audio, MQTT, Home Assistant, Companion, and any
migration of legacy Announcements data are explicitly out of scope for this repository.
