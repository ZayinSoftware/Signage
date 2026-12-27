# CLAUDE.md

Guidance for Claude Code (and other coding agents) working in this repository. It points at
authoritative sources rather than restating them, because restated details drift. Inspect the actual
source, tests, `package.json`, and CI workflow before relying on anything here or on memory of a
prior session.

## What this repository is

Signage is a first-party Ekklesia **module** in its own repository (`ZayinSoftware/Signage` on GitHub). It is not part of
the platform monorepo and vendors none of it: it builds against the published `@ekklesia/*`
module-development packages (platform ADRs 0053 and 0054), ships as one Ekklesia Module Package
(ADR 0049), and reaches PostgreSQL only through the Module Database ABI v1 executor the host hands it
(ADR 0050). Read `README.md` for what exists and the scope boundaries.

Signage owns its domain: channel groups, audience channels, timelines, slots, signage assignments,
playback rules, native images, and **its own management and display UI**. The platform shell hosts
that UI through the generic module loader and never rebuilds it; do not move Signage screens into the
platform.

## Product direction lives in the platform repository

The product documents are in the platform repository's
[`docs/product/`](https://github.com/ZayinSoftware/Ekklesia/tree/main/docs/product): `PRINCIPLES.md`,
`DESIGN.md`, and `ROADMAP.md`. Read them there; do not copy them into this repository. They are
authoritative for product direction. If this repository's documentation disagrees with them, flag the
conflict and correct the repository-local documentation; never silently follow stale text.

Rules from those documents that apply to every change here:

- **Shared resources belong to the platform.** Displays/devices, identity, branding, mail, storage,
  and module lifecycle are the platform's. Signage *consumes* displays; it assigns content to them.
- **The current display management is transitional.** Signage's viewer roster, display naming, and
  pairing instructions are what exists today, beside the platform's own `/display/setup` and
  **Settings → Displays** where a screen is paired. Signage will then select an existing platform
  display instead of keeping its own roster. Fix defects in the current
  flow, keep existing paired displays, viewer identities, cached content, and assignments working, and
  do **not** implement the Stage 1 Settings/Displays architecture early.
- **Branding.** Normal user-facing UI never hard-codes "Ekklesia" (platform ADR 0046).
- **Visual direction.** Simple and minimal; responsive; light, dark, and system modes. Normal UI
  colours come only from the shared design tokens (`@ekklesia/design-tokens`) and shared elements
  (`@ekklesia/ui`) — never a hard-coded colour. The display artifact's pure-black stage, blackout,
  and slate are content presentation, not themed UI.
- **No browser-native dialogs.** `window.alert`, `window.confirm`, and `window.prompt` are prohibited.
  Destructive actions use in-product confirmation proportional to impact: a two-step in-place
  confirmation for moderate actions, the shared `Dialog` for significant ones.
- **Plain language.** Normal church staff must understand the UI without implementation terms; do not
  expose an internal identifier merely because it exists.

## Navigation belongs to the platform

Signage declares its Dashboard pages in `ekklesia.module.json` (manifest v10) and the Dashboard draws
them as the module's own sidebar. Do not add a tab strip, a router, or `window.history` use to the
management UI; render the page `context.navigation` reports (ADR 0008). `/signage` is Playback and is
never a declared page. The display artifact never reads `navigation`.

## ADRs

`docs/architecture/decisions/` holds Signage's own ADRs; the platform's ADRs live in the Ekklesia
repository. Accepted ADRs are immutable except for status and cross-reference corrections. A changed
decision gets a new ADR that supersedes the old one; never rewrite a historical ADR to fit a change.

## Working conventions

- Canonical remote: `https://github.com/ZayinSoftware/Signage.git` (the platform is
  `ZayinSoftware/Ekklesia`; its `@ekklesia/*` packages come from npm from its first GitHub release,
  platform ADR 0105). Local clones can be behind: `git fetch --prune --tags` and branch from
  `origin/main`.
- One branch per PR off an up-to-date `origin/main`. Never push to `main`, never merge your own PR,
  and never create or push a release tag — release tags belong to the human maintainer.
- `main` merges only through its merge queue, and only the maintainer approves. An agent adds a pull
  request to the queue, through the automation account only, when all of this holds:
  - the ruleset of `main` requires the merge queue, and that rule is active;
  - the maintainer approved the latest commit, and every required check passed on that commit;
  - the maintainer has not asked to hold it: no `hold` label, and no such request in the pull request or
    the project;
  - the overlap review below found nothing unresolved;
  - its base is `main`, and every pull request it depends on has merged;
  - the independent reviewer has no "Changes requested" review outstanding on that commit, unless the
    maintainer has answered it. The author's own reply does not count.

  Where the maintainer has set an order, queue in that order. GitHub does the merge: an agent never
  merges, never bypasses a rule, and never moves a pull request to the front of the queue. The
  independent reviewer's account stays read-only and queues nothing.
- Independent tasks may run concurrently; dependencies decide the order, not a limit on open PRs
  (platform ADR 0106). Work each PR in **its own Git worktree and branch**, never one another
  thread is using. Coordinate changes another thread also makes, such as shared files, migrations,
  and CI workflows. Signage is developed, versioned, and released on its own, against published
  Ekklesia contracts only, never an unreleased Ekklesia branch. Stage 2.6's module implementation
  (Track B) may start, because Ekklesia 0.2.12 is published (platform ADRs 0137 and 0140). Use in a
  real church installation still waits until Ekklesia's Stage 2.5a is complete. Every review,
  verification, and release requirement here still applies.
- Before a pull request enters the queue, fetch `main` and review its overlaps with everything merged
  since the branch last took `main`, and with every pull request ahead of it in the queue. Where they
  overlap, wait for the other to merge, bring `main` into the branch, and resolve and review them.
  Otherwise leave the branch as it is: the queue tests it on the current `main`, and a push would cancel
  the maintainer's approval.
- Never start the **Release Signage** workflow (other than as a dry run you were asked for). A release
  is made only by that workflow, started by a maintainer listed in `.github/release-maintainers.txt`
  (`docs/releasing.md`, ADR 0009): there is no version-bump pull request. Do not edit the version in
  `package.json`, `ekklesia.module.json`, or `src/shared/version.ts`: on `main` they state
  `0.0.0-development` (ADR 0010), and only the release commit states a release. Never derive behaviour
  or a test from `main`'s version: read `SIGNAGE_VERSION`.
- A fix that needs a platform contract change is two PRs: the Ekklesia change first, then Signage,
  with the compatibility boundary explicit. Do not copy platform logic into Signage to avoid it.
- Every defect fix gets a regression test. Signage never reads the environment, opens its own socket,
  builds an Ekklesia URL, or applies a migration; all of that reaches it through the host.
- Report what you find. A defect, flaky test, documentation/ADR conflict, or CI problem outside the
  task at hand gets an issue in the repository it belongs to (here or `ZayinSoftware/Ekklesia`), as soon as
  you find it. Search for an existing issue first; something fixed in the same PR goes in that PR's
  description instead. Be descriptive: what you saw, the evidence (run and job links, commit, file
  and line), how to reproduce it, the impact, and options, and never a secret. Label it with the
  organization label for the agent that found it, `found-by/claude` or `found-by/codex` (an agent
  that cannot apply labels ends the body with a line saying so), leave it unassigned, and list what
  you filed when you report back.

## Verification

`package.json` and `.github/workflows/ci.yml` are the source of truth. From a clean checkout:

```bash
pnpm install --frozen-lockfile
pnpm lint && pnpm typecheck && pnpm test && pnpm build && pnpm validate
bash ci/check-cleanup.sh
python3 -m unittest ci/test_release_assets.py ci/test_release.py ci/test_integration.py
```

The CI `integration` check installs the real Module Package into each pinned platform (the minimum
release in `ci/platform.env`, Ekklesia `main` in `ci/platform-main.env`) and drives the Dashboard and a kiosk display in real browsers, running the display
scenarios listed in `ci/display-scenarios` (`bash ci/package.sh`, `bash ci/fetch-platform.sh`,
`bash ci/integration.sh`; it needs Docker). Unit tests passing is not evidence that a display or
browser behaviour works: verify display behaviour through the integration harness.
