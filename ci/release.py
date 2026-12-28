#!/usr/bin/env python3
"""One Signage release, as a handful of idempotent phases the `Release Signage` workflow runs in order.

Modelled on Ekklesia's `scripts/release.ts` (platform ADR 0070, ADR 0108), for Signage's own
repository, version, and artifacts (ADR 0016). Every phase decides what to do from what already
exists, never from what a previous run intended, so a failed or interrupted release is finished by
running it again with the same version.

  actors    Who started the run and who triggered this attempt must both be listed maintainers. Every
            job that is handed a credential checks this first.
  plan      Read-only. Authorizes the caller, validates the version, reads every tag, release, branch,
            CI check and ruleset it depends on, and decides `fresh` or `resume`. One release at a time
            (ADR 0016 decision 7): another version that is neither finished nor resolved in main's
            `.github/unfinished-releases.txt` stops it, and every line of that record is checked.
  commit    Builds (or, on resume, re-verifies) the release commit: main's tip with only the version
            edit applied (`ci/release_version.py`). Nothing is pushed. Writes a bundle holding it.
  check     Run in a checkout of the release commit: every versioned file states the version.
  seal      Checks the release bundle the gate built from that commit (six files, the package naming
            the version and that commit, its manifest exactly the commit's), and seals the release
            manifest: what the release is, which every later job checks against its SHA-256.
  record    The release App's token. Re-verifies everything, main's record of unfinished versions
            included, with the drafts this token sees, then prepares a DRAFT GitHub release and
            pushes `release/v<version>` and the tag `v<version>` at the release commit, and attaches
            every asset and the release manifest, reading each back. Hands on the bytes it read back.
  verify    Read-only (ADR 0017). Checks the bytes `record` read back from the draft against the sealed
            release manifest, and checks again from public data what it can prove itself: the tag and
            the branch, the release commit, and the package.
  authorization find
            `authorize`, read-only (ADR 0016 decisions 4, 5). Looks for an earlier authorization of the
            version, in the copy kept beyond Write's reach and then in GitHub's attestation store, and
            reuses only one of exactly this release. With none, builds the statement `actions/attest`
            signs with Ekklesia's own code, and only from a run at the release's base commit.
  authorization verify
            `authorize`: verifies the authorization over every release file with Ekklesia's pinned
            verifier, as an installer does, before it is handed on.
  finalize  The release App's token. Verifies the branch, the tag and the draft again, keeps the
            authorization and the release manifest it signed, which names every other file by SHA-256,
            on `release-authorization/v<version>` (ADR 0020), publishes the release with its bundle as
            the release manifest classifies it, reads it back anonymously until GitHub reports it
            published and immutable with every file's exact bytes, and verifies its authorization over
            what anyone downloads.
  abandon   The release App's token, and nothing else runs. Once main's `.github/unfinished-releases.txt`
            records the version and every line of that record holds, deletes the version's draft
            releases. Its tag and release branch stay, so the version stays spent (ADR 0016 decision 7).

The release commit is never written to `main` (it is protected): it lives on `release/v<version>` and
under the tag. `main` states `0.0.0-development` and nothing follows a release (ADR 0010): released
versions come only from the tags, the published releases and the releases made before the move to
GitHub (`.github/earlier-releases.txt`). Nothing here forces, deletes, moves,
or overwrites a ref, a release asset, or a tag. The only releases ever deleted are a second draft
`record` itself just made, and, by `abandon`, the drafts of a version main's record resolves. Inputs arrive as environment variables, never as shell.
"""

from __future__ import annotations

import base64
import datetime
import hashlib
import importlib.util
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import release_github as github  # noqa: E402
import release_version as versions  # noqa: E402

_assets_spec = importlib.util.spec_from_file_location(
    "release_assets", Path(__file__).resolve().parent / "release-assets.py"
)
assert _assets_spec is not None and _assets_spec.loader is not None
release_assets = importlib.util.module_from_spec(_assets_spec)
_assets_spec.loader.exec_module(release_assets)

MAINTAINERS_FILE = ".github/release-maintainers.txt"
OUTPUT_DIRECTORY = "build/release-prepared"  # ignored by Git and by the linters
PLAN_FILE = "release-plan.json"
COMMIT_FILE = "commit.json"
STATE_FILE = "release-state.json"
BUNDLE_FILE = "release.bundle"
ASSETS_DIRECTORY = "assets"
STATE_FORMAT = 2
# What the release is, in the format Ekklesia's verifier reads on every release it installs, a
# module's as well as its own (`RELEASE_MANIFEST_NAME` and `parseReleaseManifest` in Ekklesia's
# deploy/scripts/release-authorization.mjs; ADR 0016 decisions 4 and 6). The release carries it.
RELEASE_MANIFEST = "ekklesia-release-manifest.json"
RELEASE_MANIFEST_FORMAT = 1
SHA256_HEX = re.compile(r"[0-9a-f]{64}")
# What `record` read back from the draft, handed to `verify`, which cannot see a draft (ADR 0017).
RECORDED_DIRECTORY = "build/release-recorded"  # ignored by Git and by the linters
RECORDED_FILE = "release-recorded.json"
RECORDED_FILES = "files"
RECORDED_FORMAT = 1
# The Sigstore bundle of the release authorization, which every authorized release carries.
AUTHORIZATION_BUNDLE = "ekklesia-release-authorization.sigstore.json"
# What `authorize` hands on: the bundle it signed or found (ADR 0016 decision 5).
AUTHORIZED_DIRECTORY = "build/release-authorized"  # ignored by Git and by the linters
# Ekklesia's release authorization code, at the commit `ci/platform.env` pins, as `ci/fetch-platform.sh`
# fetches it (ADR 0016 decision 4). The workflow never names another.
AUTHORIZATION_SCRIPT = "build/platform/deploy/scripts/release-authorization.mjs"
EKKLESIA_BRIDGE = Path(__file__).resolve().parent / "ekklesia-authorization.mjs"
# What this release proves before it is authorized, each a job that must pass first: `prepare` builds
# the release commit, the Module Package and its corresponding source, and installs the package into
# Ekklesia; `verify` checks the commit, the package, the redistribution gate and the bytes the draft
# serves. Ekklesia's verifier requires exactly these of Signage.
VERIFY_CHECKS = ("release-commit", "module-package", "integration", "corresponding-source", "published-bytes")
# Attestations read per subject: GitHub's largest page. The store pages only by cursor, so a full page
# is a refusal, never a listing silently cut short.
STORE_PAGE = 100
ONE_AUTHORIZATION = 'See docs/releasing.md, "One authorization per version".'
# What the version's copy beyond Write's reach holds: the authorization, and the release manifest it
# signed, which names every other file by SHA-256 and size. Never those files: GitHub refuses a push
# with a file over 100 MiB, and the corresponding source is larger (ADR 0020).
KEPT_FILES = frozenset({AUTHORIZATION_BUNDLE, RELEASE_MANIFEST})
# What GitHub takes: a file in a push of at most 100 MiB, and a release file under 2 GiB. `seal` checks
# both, so a file too large stops a dry run, never a release that is already signed (ADR 0020).
PUSH_FILE_LIMIT = 100 * 1024 * 1024
RELEASE_FILE_LIMIT = 2 * 1024 * 1024 * 1024
# Why GitHub refused a push, by the code it gives. Only this tool's own words are repeated.
PUSH_REFUSALS = {
    "GH001": "a file in it is larger than GitHub takes in a push (GH001)",
    "GH013": "a ruleset refused it (GH013)",
}
# The maintainer's record of versions resolved without being finished, and where main keeps an
# `unavailable` version's authorization and the release manifest it signed (ADR 0016 decision 7).
UNFINISHED_RELEASES_FILE = ".github/unfinished-releases.txt"
RECORDED_AUTHORIZATIONS = ".github/release-authorizations"
# Releases published before the move to GitHub, whose tags this repository does not have (Ekklesia ADR
# 0108 §13, §19 requirement 9): released versions too, so none is ever made again.
EARLIER_RELEASES_FILE = ".github/earlier-releases.txt"
ONE_RELEASE_AT_A_TIME = 'See docs/releasing.md, "One release at a time".'
# The rulesets a repository administrator verified, which only an administrator is shown who may bypass:
# the release environment's variable, set to what `release.py rulesets` prints (ADR 0016 decision 5).
VERIFIED_RULESETS_SETTING = "SIGNAGE_RELEASE_AUTHORIZATION_RULESETS"
VERIFY_RULESETS = ("A repository administrator verifies them with `release.py rulesets` and sets the release environment's "
                   f'variable {VERIFIED_RULESETS_SETTING} to what it prints: see docs/releasing.md, "Verifying the rulesets".')
# What protects a kept copy, and what each stops anyone doing to it.
KEPT_COPY_RULES = (("creation", "creating"), ("update", "moving"), ("deletion", "deleting"))
# Bounds on Ekklesia's code: its statement building answers at once, and its verifier bounds gh itself.
BRIDGE_SECONDS = 60
VERIFY_SECONDS = 300
RELEASE_AUTHOR = {
    "GIT_AUTHOR_NAME": "Signage release workflow",
    "GIT_AUTHOR_EMAIL": "release@signage.invalid",
    "GIT_COMMITTER_NAME": "Signage release workflow",
    "GIT_COMMITTER_EMAIL": "release@signage.invalid",
}
GITHUB_SERVER = "https://github.com"
GITHUB_API = "https://api.github.com"
GITHUB_UPLOADS = "https://uploads.github.com"


class Refused(Exception):
    """The release is refused, with every reason. Before `record`, nothing has been changed."""

    def __init__(self, problems: list[str]) -> None:
        super().__init__("The release is refused:\n" + "\n".join(f"  - {problem}" for problem in problems))
        self.problems = problems


@dataclass(frozen=True)
class Environment:
    server: str
    repository: str
    api_url: str
    uploads_url: str
    token: str | None = field(repr=False)
    workdir: Path

    @property
    def remote(self) -> str:
        return f"{self.server}/{self.repository}.git"

    @property
    def github(self) -> github.GitHub:
        return github.GitHub(self.repository, self.api_url, self.uploads_url, self.server, self.token)

    @staticmethod
    def from_process() -> "Environment":
        server = os.environ.get("GITHUB_SERVER_URL", "").strip().rstrip("/")
        repository = os.environ.get("GITHUB_REPOSITORY", "").strip()
        api_url = (os.environ.get("GITHUB_API_URL", "").strip().rstrip("/")
                   or (GITHUB_API if server == GITHUB_SERVER else ""))
        uploads_url = (os.environ.get("RELEASE_UPLOADS_URL", "").strip().rstrip("/")
                       or (GITHUB_UPLOADS if api_url == GITHUB_API else ""))
        if not server or not api_url or not uploads_url or not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", repository):
            raise Refused(["GITHUB_SERVER_URL, GITHUB_REPOSITORY and GITHUB_API_URL (or github.com) must be set."])
        token = os.environ.get("RELEASE_TOKEN", "").strip() or None
        return Environment(server, repository, api_url, uploads_url, token, Path.cwd())


@dataclass(frozen=True)
class Actors:
    actor: str
    triggering: str

    @staticmethod
    def from_process() -> "Actors":
        return Actors(os.environ.get("RELEASE_ACTOR", "").strip(),
                      os.environ.get("RELEASE_TRIGGERING_ACTOR", "").strip())


@dataclass(frozen=True)
class Settle:
    """How often, and how far apart, to read GitHub again before a result counts."""
    attempts: int
    interval: float

    @staticmethod
    def from_process(attempts: int, interval_ms: int) -> "Settle":
        def number(name: str, fallback: int, least: int) -> int:
            value = os.environ.get(name, "").strip()
            return max(least, int(value)) if value.isdigit() else fallback
        return Settle(number("RELEASE_SETTLE_ATTEMPTS", attempts, 1),
                      number("RELEASE_SETTLE_INTERVAL_MS", interval_ms, 0) / 1000)


def app_id_from_process() -> int | None:
    value = os.environ.get("RELEASE_APP_ID", "").strip()
    return int(value) if re.fullmatch(r"[1-9][0-9]{0,15}", value) else None


# ---------------------------------------------------------------------------------------------------
# Git and the API
# ---------------------------------------------------------------------------------------------------


def git(env: Environment, *args: str, authenticated: bool = False, extra: dict[str, str] | None = None,
        cwd: Path | None = None, stdin: str | None = None) -> str:
    """`git`, with the credential in the environment and never in an argument or a file."""
    environment = {**os.environ, "GIT_TERMINAL_PROMPT": "0", **(extra or {})}
    # Git never follows a redirect: a push, and the credential with it, goes only to the URL named.
    config = [("http.followRedirects", "false")]
    header = None
    if authenticated and env.token:
        # actions/checkout's own scheme: HTTP basic with the token as the password, for this host only.
        header = base64.b64encode(f"x-access-token:{env.token}".encode()).decode()
        config.append((f"http.{env.server}/.extraheader", f"Authorization: Basic {header}"))
    environment["GIT_CONFIG_COUNT"] = str(len(config))
    for index, (key, value) in enumerate(config):
        environment[f"GIT_CONFIG_KEY_{index}"] = key
        environment[f"GIT_CONFIG_VALUE_{index}"] = value
    result = subprocess.run(["git", *args], cwd=cwd or env.workdir, env=environment, input=stdin,
                            capture_output=True, text=True)
    if result.returncode != 0:
        reason = " | ".join(
            line.removeprefix("remote:").strip() for line in result.stderr.splitlines() if line.strip()
        )[:800]
        for secret in (env.token, header):
            if secret:
                reason = reason.replace(secret, "***")
        raise RuntimeError(f"git {args[0]} failed: {reason or 'git failed'}")
    return result.stdout.strip()


def remote_refs(env: Environment, *patterns: str) -> dict[str, str]:
    output = git(env, "ls-remote", env.remote, *patterns, authenticated=True)
    refs: dict[str, str] = {}
    for line in output.splitlines():
        sha, _, name = line.partition("\t")
        if name.endswith("^{}"):
            refs[name[:-3]] = sha  # an annotated tag's commit
        else:
            refs.setdefault(name, sha)
    return refs


def releases_for_tag(releases: list[dict], tag: str) -> tuple[dict | None, list[dict]]:
    """What GitHub holds for one tag: its published release, and every draft naming it (drafts are
    listed only to a credential that can write)."""
    named = [release for release in releases if release.get("tag_name") == tag]
    return (next((release for release in named if not release.get("draft")), None),
            [release for release in named if release.get("draft")])


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: Path) -> str:
    return release_assets.sha256(path)


def actor_problems(env: Environment, actors: Actors) -> list[str]:
    """Who may release (Ekklesia ADR 0108 §2): the user who started the run and the user who triggered
    this attempt must both be listed, so a writer who re-runs a maintainer's job is refused."""
    path = env.workdir / MAINTAINERS_FILE
    listed = maintainers(path.read_text(encoding="utf-8") if path.is_file() else "")
    problems = []
    if actors.actor not in listed:
        problems.append(f'"{actors.actor}" is not listed in {MAINTAINERS_FILE}. Only a listed maintainer may run a release.')
    if not actors.triggering:
        problems.append("The user who triggered this attempt is unknown, so it cannot be authorized.")
    elif actors.triggering != actors.actor and actors.triggering not in listed:
        problems.append(f'This attempt was triggered by "{actors.triggering}", who is not listed in {MAINTAINERS_FILE}. '
                        "Only a listed maintainer may run or re-run a release.")
    return problems


# ---------------------------------------------------------------------------------------------------
# The release commit
# ---------------------------------------------------------------------------------------------------


def version_tree(env: Environment, base: str, version: str) -> tuple[str, list[str]]:
    """The tree `base` would have with the version edit applied, built with Git's own plumbing (no
    worktree): the tree any release commit of `base` must have, whoever made it."""
    index = tempfile.NamedTemporaryFile(prefix="signage-release-index-", delete=False)
    index.close()
    extra = {"GIT_INDEX_FILE": index.name}
    try:
        git(env, "read-tree", base, extra=extra)
        changed: list[str] = []
        for path in versions.VERSION_FILES:
            entry = git(env, "ls-tree", base, "--", path)
            if not entry:
                raise Refused([f"{base[:8]} has no {path}."])
            mode = entry.split()[0]
            text = git_show(env, base, path)
            replaced, before = versions.edited(path, text, version)
            blob = git(env, "hash-object", "-w", "--stdin", stdin=replaced)
            git(env, "update-index", "--cacheinfo", f"{mode},{blob},{path}", extra=extra)
            if before != version:
                changed.append(path)
        return git(env, "write-tree", extra=extra), changed
    except versions.VersionError as error:
        raise Refused([str(error)]) from None
    finally:
        os.unlink(index.name)


def git_show(env: Environment, commit: str, path: str) -> str:
    # `git show` would strip a trailing newline through `git()`; read the blob byte-exact instead.
    result = subprocess.run(["git", "cat-file", "blob", f"{commit}:{path}"], cwd=env.workdir,
                            capture_output=True)
    if result.returncode != 0:
        raise KeyError(path)
    return result.stdout.decode("utf-8")


def tree_version_problems(env: Environment, commit: str, version: str) -> list[str]:
    return versions.tree_problems(lambda path: git_show(env, commit, path), version)


def is_ancestor(env: Environment, ancestor: str, descendant: str) -> bool:
    try:
        git(env, "merge-base", "--is-ancestor", ancestor, descendant)
        return True
    except RuntimeError:
        return False


def release_commit_problems(env: Environment, commit: str, version: str, main_tip: str) -> list[str]:
    """A release commit is exactly one commit of main's history with the version edit applied, and
    nothing else: so nothing but the version, not the Ekklesia compatibility range nor anything else,
    can differ from what main proved."""
    parents = git(env, "rev-list", "--parents", "-n", "1", commit).split()[1:]
    if len(parents) != 1:
        return [f"Release commit {commit[:8]} must have exactly one parent."]
    parent = parents[0]
    problems: list[str] = []
    if not is_ancestor(env, parent, main_tip):
        problems.append(f"The release commit's parent {parent[:8]} is not in main's history.")
    try:
        expected, _ = version_tree(env, parent, version)
        if expected != git(env, "rev-parse", f"{commit}^{{tree}}"):
            problems.append(
                f"Release commit {commit[:8]} is not exactly its parent with the version edit applied."
            )
    except Refused as refusal:
        problems.extend(refusal.problems)
    problems.extend(tree_version_problems(env, commit, version))
    return problems


# ---------------------------------------------------------------------------------------------------
# plan
# ---------------------------------------------------------------------------------------------------


def listed_lines(text: str) -> list[str]:
    """One entry a line; `#` starts a comment, so no entry holds one."""
    return [line.split("#", 1)[0].strip() for line in text.splitlines() if line.split("#", 1)[0].strip()]


def maintainers(text: str) -> list[str]:
    return listed_lines(text)


def earlier_releases(text: str) -> tuple[list[str], list[str]]:
    """The versions released before the move to GitHub, one `MAJOR.MINOR.PATCH` a line, and what is wrong
    with the file. A line that is not a version, or a version listed twice, is a problem, never skipped:
    a version this cannot read could be made again."""
    found: list[str] = []
    problems: list[str] = []
    for line in listed_lines(text):
        if versions.parse(line) is None:
            problems.append(f'{EARLIER_RELEASES_FILE} lists "{line}", which is not MAJOR.MINOR.PATCH.')
        elif line in found:
            problems.append(f"{EARLIER_RELEASES_FILE} lists {line} twice.")
        else:
            found.append(line)
    return found, problems


def earlier_at(env: Environment, commit: str) -> tuple[list[str], list[str]]:
    """The earlier releases as `commit` holds them. No file lists none; one that cannot be read refuses
    (`file_at`), and one that is not UTF-8 text is a problem, never an empty list."""
    data = file_at(env, commit, EARLIER_RELEASES_FILE)
    try:
        text = (data or b"").decode("utf-8")
    except UnicodeDecodeError:
        return [], [f"{EARLIER_RELEASES_FILE} is not UTF-8 text."]
    return earlier_releases(text)


def classify(version: str, tag_commit: str | None, branch_commit: str | None,
             published: dict | None, recorded: "Resolved | None" = None) -> tuple[str, list[str]]:
    """A version is only ever `fresh` (nothing of it exists) or a `resume` of a release this automation
    began (its `release/v<version>` branch exists, and everything else agrees with it). Anything else is
    a version someone else used: refused, never overwritten. `published` is the tag's published
    release, if any. A version main's record resolves is spent (ADR 0016 decision 7)."""
    if recorded is not None:
        how = "is recorded unavailable" if recorded.resolution == "unavailable" else f"was {recorded.resolution}"
        return "fresh", [f"Version {version} {how} ({UNFINISHED_RELEASES_FILE}). The version is spent: release the next one."]
    if branch_commit is None:
        problems = []
        if tag_commit is not None:
            problems.append(
                f"Tag v{version} already exists and no release/v{version} branch records it, so this workflow "
                "did not make it. A tag is never moved or reused: see docs/releasing.md, "
                "\"A tag or release made by hand\"."
            )
        if published is not None:
            problems.append(
                f"A published release for v{version} already exists with no release/v{version} branch. "
                "See docs/releasing.md, \"A tag or release made by hand\"."
            )
        return "fresh", problems
    if tag_commit is not None and tag_commit != branch_commit:
        return "resume", [f"Tag v{version} is at {tag_commit[:8]} but release/v{version} is at {branch_commit[:8]}. Neither is ever moved."]
    if tag_commit is not None and published is not None:
        return "resume", [f"Version {version} is already released: tag v{version} and its published release exist."]
    if published is not None:
        return "resume", [f"A release for v{version} was published by hand before its tag existed. See docs/releasing.md, \"A tag or release made by hand\"."]
    return "resume", []


def generated_notes(env: Environment, title: str, since: str | None, base: str) -> str:
    log = git(env, "log", "--first-parent", "--format=%s%x1f%b%x1e", *([f"{since}..{base}"] if since else [base]))
    items = []
    for entry in log.split("\x1e"):
        subject, _, body = entry.strip().partition("\x1f")
        subject = subject.strip()
        # GitHub's merge commit names the pull request; its title is the first line of the body.
        merge = re.fullmatch(r"Merge pull request (#\d+) from \S+", subject)
        if merge:
            heading = body.strip().split("\n", 1)[0].strip()
            subject = f"{heading} ({merge.group(1)})" if heading else f"Pull request {merge.group(1)}"
        if not subject or subject.startswith("chore(release)") or subject.startswith("chore: release"):
            continue
        items.append(f"- {subject}")
    return "\n".join([
        f"# {title}", "", "## Changes", "",
        *(items or ["- No merged changes were found since the previous release."]),
        "", "_These notes were generated from merged pull requests. Edit this release on GitHub to refine them._", "",
    ])


def tree_of(env: Environment, commit: str) -> str | None:
    """A commit's tree: from this checkout, or through the API for a commit it does not hold (a merged
    pull request's head)."""
    try:
        return git(env, "rev-parse", f"{commit}^{{tree}}")
    except RuntimeError:
        return github.api_tree_of(env.github, commit)


# ---------------------------------------------------------------------------------------------------
# One release at a time, and the maintainer's record of unfinished versions (ADR 0016 decision 7)
# ---------------------------------------------------------------------------------------------------


@dataclass(frozen=True)
class Resolved:
    """One line of the maintainer's record: a version resolved without being finished."""
    version: str
    resolution: str  # "abandoned" or "unavailable"
    date: str
    reason: str
    # For an `unavailable` version: the SHA-256 of the release manifest its authorization signed.
    manifest_sha256: str | None = None


def unfinished_releases(text: str) -> tuple[list[Resolved], list[str]]:
    """The maintainer's record, `<version> abandoned <YYYY-MM-DD> <reason>` or `<version> unavailable
    <YYYY-MM-DD> sha256:<release manifest digest> <reason>` a line, and what is wrong with it. Only a
    reviewed pull request to main changes it, with the maintainer's code-owner review: main's
    protection is what authenticates it. Signage has no `withdrawn`: nothing of it is on npm."""
    records: list[Resolved] = []
    problems: list[str] = []
    for line in listed_lines(text):
        unavailable = re.match(r"\S+\s+unavailable(?:\s|$)", line) is not None
        match = (re.fullmatch(r"(\S+)\s+(unavailable)\s+(\d{4}-\d{2}-\d{2})\s+sha256:([0-9a-f]{64})\s+(\S.*)", line)
                 if unavailable else re.fullmatch(r"(\S+)\s+(abandoned)\s+(\d{4}-\d{2}-\d{2})\s+()(\S.*)", line))
        try:
            dated = match is not None and bool(datetime.date.fromisoformat(match.group(3)))
        except ValueError:
            dated = False
        if match is None or not dated or versions.parse(match.group(1)) is None:
            form = ("<version> unavailable <YYYY-MM-DD> sha256:<release manifest digest> <reason>" if unavailable
                    else "<version> abandoned <YYYY-MM-DD> <reason>")
            problems.append(f'{UNFINISHED_RELEASES_FILE} has "{line}", which is not "{form}".')
            continue
        version = match.group(1)
        if any(entry.version == version for entry in records):
            problems.append(f"{UNFINISHED_RELEASES_FILE} lists {version} twice.")
            continue
        records.append(Resolved(version, match.group(2), match.group(3), match.group(5).strip(), match.group(4) or None))
    return records, problems


def recorded_as(records: list[Resolved], version: str) -> Resolved | None:
    return next((entry for entry in records if entry.version == version), None)


def recorded_bundle_path(version: str) -> str:
    """Where main keeps an `unavailable` version's authorization bundle, for good."""
    return f"{RECORDED_AUTHORIZATIONS}/v{version}.sigstore.json"


def recorded_manifest_path(version: str) -> str:
    """Where main keeps the release manifest an `unavailable` version's authorization signed, byte for byte."""
    return f"{RECORDED_AUTHORIZATIONS}/v{version}.manifest.json"


def file_at(env: Environment, commit: str, path: str) -> bytes | None:
    """A file's exact bytes as `commit` holds it, or None only when `commit` has nothing at `path`. What
    cannot be read is a refusal, never "no file": a commit that cannot be read, or something at `path`
    that is not a regular file."""
    try:
        listed = git_bytes(env, "ls-tree", "-z", commit, "--", path)
    except RuntimeError:
        raise Refused([f"{path} could not be read from commit {commit[:8]}."]) from None
    if not listed:
        return None
    mode, kind = listed.split(b" ", 2)[:2]
    if kind != b"blob" or mode not in (b"100644", b"100755"):
        raise Refused([f"{path} on commit {commit[:8]} is not a regular file."])
    try:
        return git_bytes(env, "show", f"{commit}:{path}")
    except RuntimeError:
        raise Refused([f"{path} could not be read from commit {commit[:8]}."]) from None


def record_at(env: Environment, commit: str) -> tuple[list[Resolved], list[str]]:
    """The maintainer's record as `commit` holds it, and what is wrong with it. A commit with no record
    at all lists nothing, which only leaves more versions unresolved. A record that cannot be read is a
    refusal, and one that is not UTF-8 text is a problem, never an empty record."""
    data = file_at(env, commit, UNFINISHED_RELEASES_FILE)
    try:
        text = (data or b"").decode("utf-8")
    except UnicodeDecodeError:
        return [], [f"{UNFINISHED_RELEASES_FILE} is not UTF-8 text."]
    return unfinished_releases(text)


def main_commit(env: Environment) -> str:
    """main's tip as the server holds it now."""
    git(env, "fetch", "--quiet", "--no-tags", env.remote, "refs/heads/main", authenticated=True)
    return git(env, "rev-parse", "FETCH_HEAD")


def spent_problems(env: Environment, version: str) -> list[str]:
    """A version main's record resolves is spent: no run authorizes, keeps or publishes it. A record on
    main that does not hold stops the run too: whether the version is spent cannot be told from it."""
    records, problems = record_at(env, main_commit(env))
    if problems:
        return [f"{UNFINISHED_RELEASES_FILE} on main is not a record this run can read, so whether {version} is spent "
                "cannot be told: nothing is authorized or published until a reviewed pull request corrects it. "
                f"{ONE_RELEASE_AT_A_TIME}", *problems]
    found = recorded_as(records, version)
    return [] if found is None else [
        f"{UNFINISHED_RELEASES_FILE} on main records {version} as {found.resolution}: the version is spent, and no run "
        f"authorizes or publishes it (ADR 0016 decision 7). {ONE_RELEASE_AT_A_TIME}"]


class Code:
    """Ekklesia's release authorization code, loaded the first time a check needs it."""

    def __init__(self, env: Environment) -> None:
        self.env = env
        self.loaded: Ekklesia | None = None

    def __call__(self) -> "Ekklesia":
        if self.loaded is None:
            self.loaded = Ekklesia.load(self.env)
        return self.loaded


def verified_over(env: Environment, code: Code, version: str, bundle: bytes, manifest: bytes) -> list[str]:
    """Why `bundle` does not verify over `manifest` as an authorization of `version` with Ekklesia's
    pinned verifier, as an installer verifies it, or nothing."""
    with tempfile.TemporaryDirectory() as scratch:
        covered = Path(scratch) / "covered"
        covered.mkdir()
        (covered / RELEASE_MANIFEST).write_bytes(manifest)
        path = Path(scratch) / AUTHORIZATION_BUNDLE
        path.write_bytes(bundle)
        try:
            code().verify(env, version, path, covered)
        except Refused as refusal:
            return refusal.problems
    return []


def finished_problems(env: Environment, code: Code, release: dict, refs: dict[str, str]) -> list[str]:
    """Why a published release does not finish its version, or nothing (ADR 0016 decision 7): finished
    is installable under Ekklesia's checks. It is immutable; it holds its release manifest, its
    authorization bundle and exactly the files that manifest names, each with the SHA-256 the manifest
    gives it; the bundle, read as anyone reads it, verifies over that manifest with Ekklesia's pinned
    verifier; and, as Ekklesia's installer checks them, the tag and the release branch (`refs`, as the
    server lists them) both name the commit the manifest names, whose only parent is its base, in
    main's history. A published release alone does not finish a version."""
    tag = str(release.get("tag_name"))
    if release.get("immutable") is not True:
        return ["it is not immutable"]
    attached = [asset for asset in release.get("assets") or [] if isinstance(asset, dict)]
    manifest_asset = [asset for asset in attached if asset.get("name") == RELEASE_MANIFEST]
    bundle_asset = [asset for asset in attached if asset.get("name") == AUTHORIZATION_BUNDLE]
    if len(manifest_asset) != 1 or len(bundle_asset) != 1:
        return [f"it does not carry one {RELEASE_MANIFEST} and one {AUTHORIZATION_BUNDLE}"]
    try:
        manifest_bytes = github.anonymous_bytes(env.github, str(manifest_asset[0].get("browser_download_url")))
        bundle_bytes = github.anonymous_bytes(env.github, str(bundle_asset[0].get("browser_download_url")))
    except github.ServerError as error:
        return [f"its {RELEASE_MANIFEST} and {AUTHORIZATION_BUNDLE} could not be downloaded as anyone would: {error}"]
    manifest = parse_manifest(manifest_bytes)
    if manifest is None or manifest.get("version") != tag.removeprefix("v") or manifest.get("tag") != tag:
        return [f"its {RELEASE_MANIFEST} is not a release manifest of {tag}"]
    sealed = {str(asset.get("name")): str(asset.get("sha256")) for asset in manifest.get("assets") or []
              if isinstance(asset, dict)}
    names = [str(asset.get("name")) for asset in attached]
    if sorted(names) != sorted([*sealed, RELEASE_MANIFEST, AUTHORIZATION_BUNDLE]):
        return [f"it holds other files than its {RELEASE_MANIFEST} names"]
    for asset in attached:
        name = str(asset.get("name"))
        if name in sealed and asset_sha256(env, asset) != sealed[name]:
            return [f"its {name} is not the file its {RELEASE_MANIFEST} names"]
    problems = verified_over(env, code, tag.removeprefix("v"), bundle_bytes, manifest_bytes)
    return problems or installed_problems(env, tag, str(manifest.get("commit")), str(manifest.get("base")), refs)


def installed_problems(env: Environment, tag: str, commit: str, base: str, refs: dict[str, str]) -> list[str]:
    """What Ekklesia's installer refuses of a release whose authorization verified, from Git as the server
    holds it: its tag and its release branch must both name the verified release commit, whose only
    parent is the verified base, which is in main's history."""
    for ref in (f"refs/tags/{tag}", f"refs/heads/release/{tag}"):
        at = refs.get(ref)
        if at is None:
            return [f"{ref} does not exist, and an installer needs it at the release commit {commit[:8]} its "
                    "authorization names"]
        if at != commit:
            return [f"{ref} is at {at[:8]}, not the release commit {commit[:8]} its authorization names"]
    main_tip = refs.get("refs/heads/main")
    try:
        git(env, "fetch", "--quiet", "--no-tags", env.remote, f"refs/tags/{tag}", "refs/heads/main", authenticated=True)
        parents = git(env, "rev-list", "--parents", "-n", "1", commit).split()
    except RuntimeError:
        return [f"the history of its release commit {commit[:8]} could not be read"]
    if parents != [commit, base]:
        return [f"its release commit {commit[:8]} does not have the base {base[:8]} its authorization names as its only parent"]
    if main_tip is None or not is_ancestor(env, base, main_tip):
        return [f"its base {base[:8]} is not in main's history"]
    return []


def stored_bundle(entry: object) -> bytes | None:
    """A bundle GitHub's attestation store lists, as one line of compact JSON, as `actions/attest` writes it."""
    stored = entry.get("bundle") if isinstance(entry, dict) else None
    if not isinstance(stored, dict):
        return None
    return (json.dumps(stored, separators=(",", ":"), ensure_ascii=False) + "\n").encode()


def held_authorizations(env: Environment, code: Code, version: str, drafts: list[dict]) -> list[str]:
    """Where the version's drafts show an authorization of it: one carries the bundle, or GitHub's
    attestation store, read as anyone reads it, holds one by the SHA-256 of a file on them. A full
    page of the store counts as one, never as none."""
    tag = f"v{version}"
    attached = [asset for draft in drafts for asset in draft.get("assets") or [] if isinstance(asset, dict)]
    held = []
    if any(asset.get("name") == AUTHORIZATION_BUNDLE for asset in attached):
        held.append(f"The draft release of {tag} carries {AUTHORIZATION_BUNDLE}.")
    for digest in dict.fromkeys(asset_sha256(env, asset) for asset in attached):
        listed = store_listing(env, digest, anonymous=True)
        claims = (claim_of(code(), data, version, "attestation store") for data in map(stored_bundle, listed) if data)
        if len(listed) >= STORE_PAGE or any(claim is not None for claim in claims):
            held.append(f"GitHub's attestation store holds one for a file on the draft release of {tag}.")
            break
    return held


def unavailable_problems(env: Environment, code: Code, entry: Resolved,
                         read_main: Callable[[str], bytes | None]) -> list[str]:
    """An `unavailable` record checked against main alone: main holds the release manifest the record
    names, byte for byte, and the authorization bundle, which verifies over it with Ekklesia's pinned
    verifier. Nothing is read from a draft, a branch or the kept copy, so deleting any of them never
    reopens the version."""
    where = f"{UNFINISHED_RELEASES_FILE} records {entry.version} as unavailable"
    bundle_path, manifest_path = recorded_bundle_path(entry.version), recorded_manifest_path(entry.version)
    bundle = read_main(bundle_path)
    if not bundle:
        return [f"{where}, but main has no {bundle_path}: add its authorization bundle there in the same pull request, "
                "so it resolves nothing yet."]
    manifest = read_main(manifest_path)
    if not manifest:
        return [f"{where}, but main has no {manifest_path}: add the {RELEASE_MANIFEST} its authorization signed there, "
                "byte for byte, in the same pull request, so it resolves nothing yet."]
    if sha256_bytes(manifest) != entry.manifest_sha256:
        return [f"{where}, but {manifest_path} on main is not the release manifest it names "
                f"(sha256:{entry.manifest_sha256}), so it resolves nothing."]
    problems = verified_over(env, code, entry.version, bundle, manifest)
    if problems:
        return [f"{where}, but {bundle_path} does not verify over {manifest_path}, so it resolves nothing.", *problems]
    return []


def unresolved_problem(found: list[str]) -> str:
    one = len(found) == 1
    return (f"{', '.join(f'v{version}' for version in found)} {'is' if one else 'are'} still unresolved: "
            f"{'its' if one else 'their'} tag or release branch exists, and {'it is' if one else 'they are'} neither finished "
            f"nor recorded in {UNFINISHED_RELEASES_FILE}. Finish {'it' if one else 'them'} by running the release again with "
            f"that version, or resolve {'it' if one else 'them'} in that record through a reviewed pull request, before "
            f"starting another. {ONE_RELEASE_AT_A_TIME}")


def record_problems(env: Environment, code: Code, refs: dict[str, str], releases: list[dict],
                    records: list[Resolved], read_main: Callable[[str], bytes | None], *,
                    drafts_visible: bool) -> list[str]:
    """What is wrong with main's record of unfinished versions, checked line by line on every run
    (ADR 0016 decision 7):

    - no published release names a recorded version: none was made by a release run;
    - an `abandoned` version was never authorized: no kept copy holds an authorization of it, and,
      where this credential sees drafts, none of its drafts carries one and GitHub's attestation store
      holds none by the SHA-256 of a file on them;
    - an `unavailable` version's record holds on main alone (`unavailable_problems`).

    `refs` are the server's tags, release branches and kept copies; `read_main` reads a file of main."""
    problems: list[str] = []
    for entry in records:
        tag = f"v{entry.version}"
        where = f"{UNFINISHED_RELEASES_FILE} records {entry.version} as {entry.resolution}"
        published, drafts = releases_for_tag(releases, tag)
        if published is not None:
            problems.append(f"{where}, but a published release names {tag}. No release run publishes a recorded version: "
                            "look at that release before running again.")
        if entry.resolution == "abandoned":
            held = [f"{authorization_ref(entry.version)} keeps one."] if authorization_ref(entry.version) in refs else []
            if drafts_visible:
                held.extend(held_authorizations(env, code, entry.version, drafts))
            if held:
                problems.extend([f"{where}, but it has a release authorization, and an authorized version is never "
                                 f"abandoned: finish it, or record it unavailable. {ONE_RELEASE_AT_A_TIME}", *held])
        else:
            problems.extend(unavailable_problems(env, code, entry, read_main))
    return problems


def one_release_at_a_time(env: Environment, version: str, refs: dict[str, str], releases: list[dict],
                          records: list[Resolved], read_main: Callable[[str], bytes | None], *,
                          drafts_visible: bool) -> list[str]:
    """What stops a release of `version` (ADR 0016 decision 7). Every other version whose tag or release
    branch exists is unresolved until its release is finished (`finished_problems`) or main's record
    resolves it; any unresolved version stops this one. Every line of the record must hold
    (`record_problems`)."""
    code = Code(env)
    problems = record_problems(env, code, refs, releases, records, read_main, drafts_visible=drafts_visible)
    traced = {name.removeprefix(prefix) for name in refs for prefix in ("refs/tags/v", "refs/heads/release/v")
              if name.startswith(prefix)}
    unresolved: list[str] = []
    reasons: list[str] = []
    for other in sorted((value for value in traced if versions.parse(value)), key=versions.parse):  # type: ignore[arg-type]
        if other == version or recorded_as(records, other) is not None:
            continue
        published, _ = releases_for_tag(releases, f"v{other}")
        why = ["it has no published release"] if published is None else finished_problems(env, code, published, refs)
        if why:
            unresolved.append(other)
            if published is not None:
                reasons.append(f"v{other}'s published release does not finish it: {why[0]}")
                reasons.extend(why[1:])
    if unresolved:
        problems.extend([unresolved_problem(unresolved), *reasons])
    return problems


def plan(env: Environment) -> dict:
    version = os.environ.get("RELEASE_VERSION", "").strip()
    actors = Actors.from_process()
    ref = os.environ.get("GITHUB_REF", "")
    dry_run = os.environ.get("RELEASE_DRY_RUN", "").strip().lower() in ("true", "1", "yes")
    prerelease = os.environ.get("RELEASE_PRERELEASE", "true").strip().lower() not in ("false", "0", "no")
    sha = os.environ.get("GITHUB_SHA") or git(env, "rev-parse", "HEAD")
    tag, branch = f"v{version}", f"release/v{version}"
    problems: list[str] = []
    warnings: list[str] = []

    # 1. Who, and from where. Only listed maintainers; only main (a dry run may be rehearsed anywhere).
    problems.extend(actor_problems(env, actors))
    if ref != "refs/heads/main" and not dry_run:
        problems.append(f"A release runs only on main, not {ref}. A dry run may be rehearsed anywhere.")
    if versions.parse(version) is None:
        raise Refused(problems + [f'"{version}" is not a release version. Use MAJOR.MINOR.PATCH, such as 0.3.0: no "v", no suffix.'])

    # 2. Facts, read once. Releases that cannot be read stop the run: whether the version exists
    #    cannot be told without them. This job's read-only credential sees no drafts.
    refs = remote_refs(env, "refs/tags/v*", "refs/heads/release/v*", "refs/heads/release-authorization/v*",
                       "refs/heads/main")
    tags = [name.removeprefix("refs/tags/v") for name in refs if name.startswith("refs/tags/v")]
    tag_commit = refs.get(f"refs/tags/{tag}")
    branch_commit = refs.get(f"refs/heads/{branch}")
    main_tip = refs.get("refs/heads/main")
    releases = github.list_releases(env.github)
    published, drafts = releases_for_tag(releases, tag)
    records, record_problems = record_at(env, sha)
    problems.extend(record_problems)
    earlier, earlier_problems = earlier_at(env, sha)
    problems.extend(earlier_problems)
    mode, state_problems = classify(version, tag_commit, branch_commit, published, recorded_as(records, version))
    problems.extend(state_problems)

    # One release at a time (ADR 0016 decision 7): another unresolved version stops this one, and every
    # line of the maintainer's record must hold. Only durable evidence decides it, never a draft: this
    # credential sees none. `record` checks again, against main as it is then, before anything is written.
    problems.extend(one_release_at_a_time(env, version, refs, releases, records, lambda path: file_at(env, sha, path),
                                          drafts_visible=False))

    # 3. What is released: main's tip, or on resume the recorded commit's parent.
    base, existing = sha, None
    if mode == "resume" and branch_commit is not None:
        existing = branch_commit
        git(env, "fetch", "--quiet", env.remote, f"refs/heads/{branch}", authenticated=True)
        tip = sha if dry_run else (main_tip or sha)
        if main_tip and not dry_run:
            git(env, "fetch", "--quiet", env.remote, "refs/heads/main", authenticated=True)
        recorded = release_commit_problems(env, branch_commit, version, tip)
        problems.extend(recorded)
        if not recorded:
            base = git(env, "rev-parse", f"{branch_commit}^")
    elif ref == "refs/heads/main" and main_tip is not None and main_tip != sha:
        problems.append(f"main is at {main_tip[:8]} but this run checked out {sha[:8]}. Run the release again so it releases main's current tip.")

    # 4. Is it a version that may be released? Released versions come from the tags, the published
    #    releases and the releases made before the move to GitHub, never from main's files (ADR 0010).
    #    On resume, the version's own traces are not "existing"; an earlier release is never this
    #    release's own trace, so it always is.
    known = [value for value in tags if value != version]
    known.extend(value for value in (entry.get("tag_name", "").removeprefix("v")
                                     for entry in releases if not entry.get("draft")) if value != version)
    known.extend(earlier)
    if published is not None and mode == "fresh":
        known.append(version)
    try:
        main_version = json.loads(git_show(env, base, versions.PACKAGE_JSON)).get("version")
    except (KeyError, json.JSONDecodeError):
        main_version = None
    if main_version != versions.DEVELOPMENT_VERSION:
        problems.append(f"main states {main_version!r} in {versions.PACKAGE_JSON}, not {versions.DEVELOPMENT_VERSION}. "
                        "Released versions are never written to main (ADR 0010); only the release commit states one.")
    problems.extend(versions.requested_version_problems(version, known))

    # 5. Has CI passed on what is released? Only checks the GitHub Actions app ran for ci.yml count
    #    (Ekklesia ADR 0108 §3).
    evidence, description = None, None
    rules: list[dict] = []
    try:
        rules, required = github.main_protection(env.github)
        evidence, description, ci_problems = github.ci_verdict(env.github, base, required,
                                                               lambda commit: tree_of(env, commit))
    except github.ServerError as error:
        ci_problems = [f"CI evidence could not be read: {error}"]
    if ref == "refs/heads/main" or mode == "resume":
        problems.extend(ci_problems)
    else:
        warnings.extend(f"(dry run on {ref}) {problem}" for problem in ci_problems)

    # 6. Would a ruleset stop the release App creating the branch or the tag? Only `record` can prove
    #    it; here it is checked as far as this credential can read (0108 §4).
    needed = ([f"refs/heads/{branch}"] if branch_commit is None else []) + ([f"refs/tags/{tag}"] if tag_commit is None else [])
    if needed:
        rule_problems, rule_warnings = github.ruleset_verdict(env.github, needed, self_app=False,
                                                              app_id=app_id_from_process())
        problems.extend(rule_problems)
        warnings.extend(rule_warnings)

    if problems:
        raise Refused(problems)

    # 7. Notes: the inputs, then a draft prepared on GitHub for the tag (when this credential can see
    #    drafts; `record` looks again with the App's), then generated.
    draft = drafts[0] if drafts else None
    title = os.environ.get("RELEASE_TITLE", "").strip() or (draft or {}).get("name", "").strip() or f"Signage {tag}"
    body = os.environ.get("RELEASE_NOTES", "").replace("\\n", "\n").strip()
    source = "inputs"
    if not body and draft is not None and (draft.get("body") or "").strip():
        body, source = draft["body"].strip(), "draft"
    if not body:
        published_versions = sorted((value for value in known if value in tags and versions.parse(value)),
                                    key=versions.parse)  # type: ignore[arg-type]
        since = f"refs/tags/v{published_versions[-1]}" if published_versions else None
        if since:
            try:
                git(env, "rev-parse", "--verify", "--quiet", f"{since}^{{commit}}")
            except RuntimeError:
                try:
                    git(env, "fetch", "--quiet", env.remote, f"{since}:{since}", authenticated=True)
                except RuntimeError:
                    since = None
                    warnings.append("The previous release's tag could not be read; the notes list all of main's history.")
        body, source = generated_notes(env, title, since, base), "generated"
    return {
        "planFormat": 1,
        "version": version,
        "tag": tag,
        "branch": branch,
        "mode": mode,
        "dryRun": dry_run,
        "actor": actors.actor,
        "runId": os.environ.get("GITHUB_RUN_ID", "local"),
        "base": base,
        "existingCommit": existing,
        "ciEvidence": description,
        "ciRecord": evidence,
        "mainRules": rules,
        "notes": {"title": title, "body": body, "source": source},
        "prerelease": prerelease,
        "warnings": warnings,
    }


# ---------------------------------------------------------------------------------------------------
# commit, check, seal
# ---------------------------------------------------------------------------------------------------


def bundle_ref(version: str) -> str:
    return f"refs/signage-release/v{version}"


def make_commit(env: Environment, planned: dict, out: Path) -> dict:
    version, base = planned["version"], planned["base"]
    out.mkdir(parents=True, exist_ok=True)
    if planned["mode"] == "resume" and planned["existingCommit"]:
        # Recorded by an earlier run: `plan` fetched it and proved it against main. It is never rebuilt
        # (a new commit would differ in its timestamp), and `record` and `finalize` fetch it from its branch.
        commit = planned["existingCommit"]
        problems = release_commit_problems(env, commit, version, base)
        if problems:
            raise Refused(problems)
        return {"commit": commit, "parent": base, "created": False, "changed": [],
                "tree": git(env, "rev-parse", f"{commit}^{{tree}}")}
    tree, changed = version_tree(env, base, version)
    message = "\n".join([
        f"chore(release): {version}", "",
        f"Version edit only: the release of {base[:12]} as v{version}.",
        f"Started by {planned['actor']}; workflow run {planned['runId']}.", "",
    ])
    commit = git(env, "commit-tree", tree, "-p", base, "-m", message, extra=RELEASE_AUTHOR)
    problems = release_commit_problems(env, commit, version, base)
    if problems:
        raise Refused(problems)
    # A commit made here exists only in this job's checkout: `record` receives it as a bundle.
    ref = bundle_ref(version)
    git(env, "update-ref", ref, commit)
    try:
        git(env, "bundle", "create", "--quiet", str(out / BUNDLE_FILE), ref, f"^{base}")
        git(env, "bundle", "verify", "--quiet", str(out / BUNDLE_FILE))
    finally:
        try:
            git(env, "update-ref", "-d", ref)
        except RuntimeError:
            pass
    return {"commit": commit, "parent": base, "created": True, "changed": changed, "tree": tree}


def check_checkout(env: Environment, version: str, commit: str) -> None:
    """In a checkout of the release commit: it is that commit, unmodified, and every versioned file
    states the version (the same consistency check the gate always ran, now on the release commit)."""
    problems = []
    if git(env, "rev-parse", "HEAD") != commit:
        problems.append(f"The checkout is not the release commit {commit[:8]}.")
    if git(env, "status", "--porcelain", "--untracked-files=no"):
        problems.append("The release checkout has changes to tracked files.")
    problems.extend(versions.tree_problems(lambda path: (env.workdir / path).read_text(encoding="utf-8"), version))
    if problems:
        raise Refused(problems)


def packaged_manifest(archive: Path) -> dict:
    with tarfile.open(archive, "r:gz") as bundle:
        member = bundle.getmember("signage/ekklesia.module.json")
        extracted = bundle.extractfile(member)
        if extracted is None:
            raise KeyError(member.name)
        return json.loads(extracted.read())


def file_size_problems(sizes: dict[str, int]) -> list[str]:
    """Every file the release carries is one GitHub takes, on the release and, for one that is kept, in
    a push: found out before anything is made."""
    problems = []
    for name, size in sorted(sizes.items()):
        if size >= RELEASE_FILE_LIMIT:
            problems.append(f"{name} is {size:,} bytes. GitHub takes a release file only under {RELEASE_FILE_LIMIT:,} bytes, "
                            "so it could not be published.")
        elif name in KEPT_FILES and size > PUSH_FILE_LIMIT:
            problems.append(f"{name} is {size:,} bytes. GitHub takes a file in a push only up to {PUSH_FILE_LIMIT:,} bytes, "
                            "so `finalize` could not keep it.")
    return problems


def seal(env: Environment, planned: dict, committed: dict, assets: Path, out: Path) -> dict:
    """The bundle the gate built from the release commit: exactly the six release files (verified by
    `release-assets.py`), the package naming this version and this commit, and the manifest inside it
    exactly the release commit's, so its version and its Ekklesia compatibility are what was released."""
    tag, commit = planned["tag"], committed["commit"]
    if planned.get("ciRecord") is None and not planned["dryRun"]:
        raise Refused(["The plan holds no CI evidence for the base commit, so no release manifest is made."])
    problems = file_size_problems({path.name: path.stat().st_size for path in assets.iterdir() if path.is_file()})
    if problems:
        raise Refused(problems)
    try:
        files = release_assets.expected_paths(assets, tag, commit)
    except release_assets.Refused as error:
        raise Refused([str(error)]) from None
    package = files[0]
    try:
        inside = packaged_manifest(package)
        if inside != json.loads(git_show(env, commit, versions.MODULE_MANIFEST)):
            problems.append(f"The manifest inside {package.name} is not the release commit's.")
    except (KeyError, tarfile.TarError, json.JSONDecodeError):
        problems.append(f"{package.name} holds no readable signage/ekklesia.module.json.")
    if problems:
        raise Refused(problems)
    target = out / ASSETS_DIRECTORY
    target.mkdir(parents=True, exist_ok=True)
    recorded = []
    for path in files:
        if path.parent.resolve() != target.resolve():
            shutil.copy2(path, target / path.name)
        recorded.append({"name": path.name, "sha256": sha256_file(path), "size": path.stat().st_size})
    manifest = (json.dumps(release_manifest(env, planned, committed, recorded), indent=2, sort_keys=True) + "\n").encode()
    problems = file_size_problems({RELEASE_MANIFEST: len(manifest)})
    if problems:
        raise Refused(problems)
    (target / RELEASE_MANIFEST).write_bytes(manifest)
    state = {
        "stateFormat": STATE_FORMAT,
        "version": planned["version"],
        "tag": tag,
        "branch": planned["branch"],
        "base": committed["parent"],
        "commit": commit,
        "tree": committed["tree"],
        "notes": planned["notes"],
        "prerelease": planned["prerelease"],
        "assets": recorded,
        "releaseManifest": {"name": RELEASE_MANIFEST, "sha256": sha256_bytes(manifest), "size": len(manifest)},
    }
    (out / STATE_FILE).write_text(json.dumps(state, indent=2) + "\n", encoding="utf-8")
    return state


def release_manifest(env: Environment, planned: dict, committed: dict, assets: list[dict]) -> dict:
    """What the release is (ADR 0016 decision 6; Ekklesia ADR 0108 §18, §19): its version and commits,
    every other file it carries by SHA-256, whether it is a pre-release, and main's rules and the CI
    evidence it was released on. The release authorization signs this file, and the published release
    and every installer take the classification only from it. Signage publishes no npm package."""
    return {
        "releaseManifest": RELEASE_MANIFEST_FORMAT,
        "repository": env.repository,
        "version": planned["version"],
        "tag": planned["tag"],
        "branch": planned["branch"],
        "prerelease": planned["prerelease"],
        "commit": committed["commit"],
        # main's commit the release was made from: the release commit's only parent.
        "base": committed["parent"],
        "workflowRun": planned["runId"],
        "assets": assets,
        "packages": [],
        # null only in a rehearsal away from main, which never becomes a release.
        "main": {"rules": planned.get("mainRules") or [], "ci": planned.get("ciRecord")},
    }


def release_files(state: dict) -> list[dict]:
    """Every file the release carries: the six the gate built, and the release manifest."""
    return [*state["assets"], state["releaseManifest"]]


# A new run of a recorded release seals its own manifest, naming its own run and what it found about
# main. It describes the same release when everything else agrees.
RUN_FIELDS = ("workflowRun", "main")


def describes(manifest: dict) -> dict:
    return {key: value for key, value in manifest.items() if key not in RUN_FIELDS}


def parse_manifest(data: bytes) -> dict | None:
    try:
        parsed = json.loads(data)
    except (json.JSONDecodeError, UnicodeDecodeError):
        return None
    return parsed if isinstance(parsed, dict) and parsed.get("releaseManifest") == RELEASE_MANIFEST_FORMAT else None


def sealed_manifest(out: Path) -> dict:
    manifest = parse_manifest((out / ASSETS_DIRECTORY / RELEASE_MANIFEST).read_bytes())
    if manifest is None:
        raise Refused([f"{RELEASE_MANIFEST} in the artifact is not a release manifest."])
    return manifest


def read_state(env: Environment, out: Path, sealed_sha256: str) -> dict:
    """What `prepare` handed on, trusted only once its release manifest is the one `prepare` sealed
    (by the SHA-256 `prepare` reported), and every file is the one that manifest names."""
    if not SHA256_HEX.fullmatch(sealed_sha256):
        raise Refused([f"The SHA-256 of the {RELEASE_MANIFEST} that `prepare` sealed was not handed on, so nothing in the artifact is trusted."])
    state = json.loads((out / STATE_FILE).read_text(encoding="utf-8"))
    if state.get("stateFormat") != STATE_FORMAT:
        raise Refused([f"{STATE_FILE} is not a release state this tool reads."])
    sealed = state.get("releaseManifest")
    if not isinstance(sealed, dict) or sealed.get("name") != RELEASE_MANIFEST:
        raise Refused([f"{STATE_FILE} names another release manifest than {RELEASE_MANIFEST}, so nothing in the artifact is trusted."])
    problems = []
    for asset in state["assets"]:
        path = out / ASSETS_DIRECTORY / asset["name"]
        if not path.is_file() or sha256_file(path) != asset["sha256"]:
            problems.append(f"{asset['name']} in the artifact is not the file the gate sealed.")
    # The release manifest is read once: the bytes whose SHA-256 is checked are the bytes parsed.
    path = out / ASSETS_DIRECTORY / RELEASE_MANIFEST
    data = path.read_bytes() if path.is_file() else None
    if data is None or sha256_bytes(data) != sealed.get("sha256"):
        problems.append(f"{RELEASE_MANIFEST} in the artifact is not the file the gate sealed.")
    if problems:
        raise Refused(problems)
    if sha256_bytes(data) != sealed_sha256:
        raise Refused([f"{RELEASE_MANIFEST} in the artifact is not the one `prepare` sealed."])
    manifest = parse_manifest(data)
    if manifest is None:
        raise Refused([f"{RELEASE_MANIFEST} in the artifact is not a release manifest."])
    expected = {"repository": env.repository, "version": state["version"], "tag": state["tag"],
                "branch": state["branch"], "prerelease": state["prerelease"], "commit": state["commit"],
                "base": state["base"],
                "assets": [{key: asset[key] for key in ("name", "sha256", "size")} for asset in state["assets"]]}
    differs = sorted(key for key, value in expected.items() if manifest.get(key) != value)
    if differs:
        raise Refused([f"{RELEASE_MANIFEST} does not describe the release that was handed on: {', '.join(differs)}."])
    return state


# ---------------------------------------------------------------------------------------------------
# record, finalize
# ---------------------------------------------------------------------------------------------------


def obtain_commit(env: Environment, state: dict, out: Path, branch_on_server: str | None) -> None:
    def present() -> bool:
        try:
            return git(env, "cat-file", "-t", state["commit"]) == "commit"
        except RuntimeError:
            return False

    if present():
        return
    bundle = out / BUNDLE_FILE
    if bundle.is_file():
        git(env, "fetch", "--quiet", str(bundle), bundle_ref(state["version"]))
    elif branch_on_server is not None:
        git(env, "fetch", "--quiet", env.remote, f"refs/heads/{state['branch']}", authenticated=True)
    else:
        raise Refused([f"The release commit {state['commit'][:8]} is not here, the artifact holds no {BUNDLE_FILE}, and {state['branch']} does not exist. Run the release again from the start."])
    if git(env, "rev-parse", "FETCH_HEAD") != state["commit"] or not present():
        raise Refused(["What was fetched is not the release commit that was verified."])


def asset_sha256(env: Environment, asset: dict) -> str:
    """An asset's SHA-256: GitHub's own digest when it states one, otherwise the bytes themselves."""
    digest = asset.get("digest")
    if isinstance(digest, str) and re.fullmatch(r"sha256:[0-9a-f]{64}", digest):
        return digest.removeprefix("sha256:")
    return sha256_bytes(github.asset_bytes(env.github, asset["id"]))


def earlier_manifest(env: Environment, release: dict, state: dict, carried: bytes) -> dict | None:
    """The release manifest another run of this release left on the draft, when it is not the one this
    run's release carries (`carried`: its own, or the kept copy's). A new run seals its own, naming its
    own run; one replaces another only when both describe the same release: the version, commits,
    classification and files. Any other is refused here, before anything is written, and is never
    replaced."""
    found = [asset for asset in release.get("assets") or [] if asset.get("name") == RELEASE_MANIFEST]
    if len(found) != 1 or asset_sha256(env, found[0]) == sha256_bytes(carried):
        return None
    earlier = parse_manifest(github.asset_bytes(env.github, found[0]["id"]))
    ours = parse_manifest(carried)
    if ours is None:
        raise Refused([f"The {RELEASE_MANIFEST} this release carries is not a release manifest."])
    if earlier is None or describes(earlier) != describes(ours):
        if earlier is not None and describes({**earlier, "prerelease": ours["prerelease"]}) == describes(ours):
            reason = f"it is {'a pre-release' if earlier['prerelease'] else 'a full release'}, and this run's is not"
        else:
            reason = "its version, commits or files differ"
        raise Refused([f"The draft of {state['tag']} holds the {RELEASE_MANIFEST} of another release of {state['tag']} "
                       f"({reason}). It is never replaced: run the release again as the release it describes."])
    return found[0]


def unbuilt_files(release: dict, wanted: set[str]) -> list[str]:
    """A refusal naming every file on the release that this release did not build, or nothing."""
    extra = sorted({str(asset.get("name")) for asset in release.get("assets") or []} - wanted)
    return [f"The release holds files this release did not build: {extra}. Remove them from the draft on GitHub, then run again."] if extra else []


def ensure_assets(env: Environment, release_id: int, state: dict, out: Path, *, renew_manifest: bool = False,
                  files: list[dict] | None = None, held: dict[str, bytes] | None = None,
                  tolerated: frozenset[str] = frozenset()) -> dict:
    """Every file the release carries is on it exactly once with exactly its bytes; missing ones are
    uploaded to a draft, and anything else on the release is a stop, in the release as it is after the
    uploads too, which is what `finalize` publishes, except a file `tolerated` names (`record` leaves
    the authorization bundle `finalize` attached to the job that checks it). The files are `files`,
    whose bytes are `held` (by default the sealed files in the artifact). Nothing is ever replaced or
    deleted, except, with `renew_manifest`, another run's release manifest of the same release on a
    draft: `record` replaces it with this run's, and `finalize` with the kept copy's. Two runs
    uploading the same file at once is not a failure: GitHub keeps one, and its bytes are what is
    checked."""
    release = github.release_by_id(env.github, release_id)
    if release is None:
        raise Refused(["The draft release disappeared."])
    files = files if files is not None else release_files(state)
    held = held if held is not None else {asset["name"]: (out / ASSETS_DIRECTORY / asset["name"]).read_bytes()
                                          for asset in files}
    present = [asset.get("name") for asset in release.get("assets") or []]
    wanted = {asset["name"] for asset in files}
    problems = unbuilt_files(release, wanted | tolerated)
    if problems:
        raise Refused(problems)
    earlier = earlier_manifest(env, release, state, held[RELEASE_MANIFEST]) \
        if renew_manifest and release.get("draft") else None
    if earlier is not None:
        github.delete_asset(env.github, earlier["id"])
        release = github.release_by_id(env.github, release_id) or release
        present = [asset.get("name") for asset in release.get("assets") or []]
    for asset in files:
        if asset["name"] in present:
            continue
        if not release.get("draft"):
            raise Refused([f"{asset['name']} is missing from the published release, which can no longer change."])
        try:
            github.upload_asset(env.github, release_id, asset["name"], held[asset["name"]])
        except github.ServerError as error:
            if error.code != "already_exists":
                raise
    after = github.release_by_id(env.github, release_id)
    if after is None:
        raise Refused(["The draft release disappeared."])
    # Someone with Write can attach a file while this run uploads: the whole inventory is checked
    # again, not only the sealed names, so nothing unbuilt is ever published with the release.
    problems = unbuilt_files(after, wanted | tolerated)
    for asset in files:
        found = [entry for entry in after.get("assets") or [] if entry.get("name") == asset["name"]]
        if len(found) != 1:
            problems.append(f"{asset['name']} is not attached to the release exactly once.")
            continue
        remote = asset_sha256(env, found[0])
        if remote != asset["sha256"]:
            problems.append(f"{asset['name']} on the release has other bytes than the artifact ({remote[:12]} vs {asset['sha256'][:12]}). It is not replaced: delete it from the draft on GitHub, then run again.")
    if problems:
        raise Refused(problems)
    return after


def ensure_ref(env: Environment, ref: str, commit: str, on_server: str | None) -> str:
    """Pushes `ref` at the release commit unless it is there already; anything else is a stop."""
    if on_server is not None:
        if on_server != commit:
            raise Refused([f"{ref} is at {on_server[:8]}, not the release commit {commit[:8]}. It is not moved."])
        return "found"
    try:
        git(env, "push", "--quiet", env.remote, f"{commit}:{ref}", authenticated=True)
    except RuntimeError:
        # Pushed already by an attempt GitHub had not finished answering: as good as this one's.
        if remote_refs(env, ref).get(ref) != commit:
            raise
    after = remote_refs(env, ref).get(ref)
    if after != commit:
        raise Refused([f"{ref} is {after[:8] if after else 'absent'} after the push, not the release commit {commit[:8]}."])
    return "created"


def draft_edit(state: dict, fields: dict) -> dict:
    """An edit of this release's draft. GitHub keeps a draft's tag only while every edit of it names the
    tag: one without `tag_name`, whether of its notes, its target or its publication, may leave the draft
    `untagged-<hash>`, which no lookup by tag finds. So every edit names the tag again."""
    return {**fields, "tag_name": state["tag"]}


def current_drafts(env: Environment, tag: str, settle: Settle) -> list[dict]:
    """The version's drafts as GitHub lists them now. GitHub's list can lag a write, so more than one
    is read again a few times before it is refused as drafts a person made."""
    _, drafts = releases_for_tag(github.list_releases(env.github), tag)
    for _ in range(1, settle.attempts):
        if len(drafts) <= 1:
            break
        time.sleep(settle.interval)
        _, drafts = releases_for_tag(github.list_releases(env.github), tag)
    return drafts


def ensure_draft(env: Environment, state: dict, settle: Settle) -> dict:
    """The draft for this release: the one that exists, or a new one. If another appeared at the same
    time, the oldest is kept and this run deletes only the empty draft it made itself."""
    existing = current_drafts(env, state["tag"], settle)
    fields = {"name": state["notes"]["title"], "body": state["notes"]["body"], "prerelease": state["prerelease"]}
    if len(existing) == 1:
        draft = existing[0]
        # Notes a maintainer wrote in the draft win over generated ones: `prepare` cannot read drafts
        # (its token is read-only), so this is where they are found. Typed inputs win over both.
        keep = state["notes"]["source"] != "inputs" and (draft.get("body") or "").strip() != ""
        updated = github.api(env.github, "PATCH", f"/releases/{draft['id']}",
                             draft_edit(state, {"prerelease": state["prerelease"]} if keep else fields))
        return updated if isinstance(updated, dict) else draft
    if len(existing) > 1:
        raise Refused([f"{len(existing)} draft releases name {state['tag']}. Delete all but one on GitHub, then run again."])
    # The parent is on main already; the tag, pushed next, is what the release publishes.
    created = github.api(env.github, "POST", "/releases",
                         {**fields, "draft": True, "tag_name": state["tag"], "target_commitish": state["base"]})
    if not isinstance(created, dict) or not isinstance(created.get("id"), int):
        raise Refused(["The draft release could not be created."])
    _, drafts = releases_for_tag(github.list_releases(env.github), state["tag"])
    oldest = min(drafts, key=lambda draft: draft.get("id", 0), default=None)
    if oldest is not None and oldest.get("id") != created["id"]:
        github.api(env.github, "DELETE", f"/releases/{created['id']}")
        return oldest
    return created


def verified_against_main(env: Environment, state: dict, out: Path) -> dict[str, str]:
    refs = remote_refs(env, "refs/heads/main", "refs/heads/release/v*", "refs/tags/v*",
                       "refs/heads/release-authorization/v*")
    if "refs/heads/main" not in refs:
        raise Refused(["main could not be read."])
    git(env, "fetch", "--quiet", env.remote, "refs/heads/main", authenticated=True)
    main_tip = git(env, "rev-parse", "FETCH_HEAD")
    obtain_commit(env, state, out, refs.get(f"refs/heads/{state['branch']}"))
    problems = release_commit_problems(env, state["commit"], state["version"], main_tip)
    if git(env, "rev-parse", f"{state['commit']}^{{tree}}") != state["tree"]:
        problems.append("The release commit's tree is not the one that was built and proven.")
    if problems:
        raise Refused(problems)
    return refs


def read_back(env: Environment, release: dict, state: dict, target: Path) -> None:
    """Every release file as the draft serves it, downloaded with the App's token and handed to
    `verify` with the digest GitHub lists for it: a read-only credential cannot see a draft (ADR 0017)."""
    if target.exists():
        shutil.rmtree(target)
    (target / RECORDED_FILES).mkdir(parents=True)
    # The whole inventory GitHub returned, not only the sealed names: a file nobody built is never
    # left out of what is handed on, and a draft that changes while it is read is not handed on at all.
    # The authorization bundle an earlier run's `finalize` attached is not read back: `finalize` checks
    # it against the authorization this run's `authorize` hands on before anything is published.
    problems = unbuilt_files(release, {asset["name"] for asset in release_files(state)} | {AUTHORIZATION_BUNDLE})
    if problems:
        raise Refused(problems)
    files = []
    for asset in release_files(state):
        found = [entry for entry in release.get("assets") or [] if entry.get("name") == asset["name"]]
        if len(found) != 1:
            raise Refused([f"{asset['name']} is not attached to the draft exactly once."])
        data = github.asset_bytes(env.github, found[0]["id"])
        if sha256_bytes(data) != asset["sha256"]:
            raise Refused([f"{asset['name']} as the draft serves it is not the sealed file."])
        (target / RECORDED_FILES / asset["name"]).write_bytes(data)
        digest = found[0].get("digest")
        files.append({"name": asset["name"], "sha256": sha256_bytes(data), "size": len(data),
                      "listedDigest": digest if isinstance(digest, str) else None})
    again = github.release_by_id(env.github, release["id"])
    inventory = lambda seen: sorted((str(entry.get("id")), str(entry.get("name"))) for entry in seen.get("assets") or [])
    if again is None or inventory(again) != inventory(release):
        raise Refused([f"The draft's files changed while they were read back: {sorted(name for _, name in inventory(again or {}))}. "
                       "Look at the draft on GitHub, remove any file this release did not build, then run again."])
    recorded = {"recordedFormat": RECORDED_FORMAT, "tag": state["tag"], "draftId": release["id"], "files": files}
    (target / RECORDED_FILE).write_text(json.dumps(recorded, indent=2) + "\n", encoding="utf-8")


def record(env: Environment, out: Path, actors: Actors, app_id: int | None, settle: Settle, sealed: str,
           recorded: Path) -> dict:
    if not env.token:
        raise Refused(["Recording a release needs a credential."])
    # Everything again before the first write: who, what was handed on, main, and what exists.
    problems = actor_problems(env, actors)
    if problems:
        raise Refused(problems)
    state = read_state(env, out, sealed)
    refs = verified_against_main(env, state, out)
    branch_ref, tag_ref = f"refs/heads/{state['branch']}", f"refs/tags/{state['tag']}"
    if refs.get(branch_ref) is None and refs.get("refs/heads/main") != state["base"]:
        problems.append(f"main has moved to {refs['refs/heads/main'][:8]} since {state['base'][:8]} was planned. Run the release again.")
    releases = github.list_releases(env.github)
    published, drafts = releases_for_tag(releases, state["tag"])
    # One release at a time, and never a version main's record resolves (ADR 0016 decision 7), checked
    # again against main as it is now, with the drafts this token sees, before anything is written.
    main = main_commit(env)
    records, record_problems = record_at(env, main)
    problems.extend(record_problems)
    _, state_problems = classify(state["version"], refs.get(tag_ref), refs.get(branch_ref), published,
                                 recorded_as(records, state["version"]))
    problems.extend(state_problems)
    if published is not None and not state_problems:
        problems.append(f"Release {state['tag']} is already published, so it is not this run's draft.")
    problems.extend(one_release_at_a_time(env, state["version"], refs, releases, records,
                                          lambda path: file_at(env, main, path), drafts_visible=True))
    if problems:
        raise Refused(problems)
    if len(drafts) == 1:
        # Another release's manifest stops the run here.
        replaced = earlier_manifest(env, drafts[0], state, (out / ASSETS_DIRECTORY / RELEASE_MANIFEST).read_bytes())
        # An earlier run's manifest that an authorization signed, while nothing is kept, may be the
        # only copy of what was authorized: it is never replaced (ADR 0016 decision 5). Any attestation
        # of its digest counts as one; a kept copy holds the manifest a new run publishes instead.
        if replaced is not None and read_kept_copy(env, state["version"]) is None \
                and store_listing(env, asset_sha256(env, replaced), anonymous=True):
            raise Refused([f"The draft release of {state['tag']} holds the {RELEASE_MANIFEST} that {state['tag']}'s release "
                           "authorization signed, and that authorization is not kept yet, so a new run cannot finish "
                           f"{state['tag']}: re-run the failed jobs of the run that authorized it. {ONE_AUTHORIZATION}"])

    # A ruleset that would stop the App is found before anything is written.
    needed = [ref for ref in (branch_ref, tag_ref) if refs.get(ref) is None]
    if needed:
        rule_problems, _ = github.ruleset_verdict(env.github, needed, self_app=True, app_id=app_id)
        if rule_problems:
            raise Refused(rule_problems)

    # The draft first, then the branch and the tag. A branch whose draft is gone means someone deleted
    # the draft, which decides nothing: resuming makes it again.
    draft = ensure_draft(env, state, settle)
    branch = ensure_ref(env, branch_ref, state["commit"], refs.get(branch_ref))
    tag = ensure_ref(env, tag_ref, state["commit"], refs.get(tag_ref))
    github.api(env.github, "PATCH", f"/releases/{draft['id']}", draft_edit(state, {"target_commitish": state["commit"]}))
    ready = ensure_assets(env, draft["id"], state, out, renew_manifest=True,
                          tolerated=frozenset({AUTHORIZATION_BUNDLE}))
    read_back(env, ready, state, recorded)
    return {"branch": branch, "tag": tag, "draftId": draft["id"]}


def read_back_problems(state: dict, recorded: Path) -> list[str]:
    """The draft as `record` read it back holds exactly the files the sealed release manifest names,
    each once, with the manifest's bytes and the digest GitHub lists for it, and nothing else."""
    try:
        handed = json.loads((recorded / RECORDED_FILE).read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return ["`record` handed on no read-back of the draft, so the draft's files are unproven."]
    if not isinstance(handed, dict) or handed.get("recordedFormat") != RECORDED_FORMAT or handed.get("tag") != state["tag"]:
        return [f"What `record` handed on is not a read-back of the draft of {state['tag']}."]
    listed = [entry for entry in handed.get("files") or [] if isinstance(entry, dict)]
    directory = recorded / RECORDED_FILES
    on_disk = sorted(path.name for path in directory.iterdir()) if directory.is_dir() else []
    wanted = release_files(state)
    names = {asset["name"] for asset in wanted}
    problems = []
    extra = sorted(({str(entry.get("name")) for entry in listed} | set(on_disk)) - names)
    if extra:
        problems.append(f"The draft held files the release manifest does not name: {extra}.")
    for asset in wanted:
        entries = [entry for entry in listed if entry.get("name") == asset["name"]]
        path = directory / asset["name"]
        if len(entries) != 1 or not path.is_file():
            problems.append(f"{asset['name']} was not read back from the draft exactly once.")
            continue
        if sha256_file(path) != asset["sha256"]:
            problems.append(f"{asset['name']} as the draft served it has other bytes than the release manifest names.")
        # ADR 0017 decision 3: GitHub's listed digest is the manifest's for every file. One GitHub lists
        # no digest for is not proven by GitHub's own record, so it is refused as any other is.
        listed_digest = entries[0].get("listedDigest")
        if listed_digest is None:
            problems.append(f"GitHub lists no digest for {asset['name']} on the draft, so its own record does not prove the file.")
        elif listed_digest != f"sha256:{asset['sha256']}":
            problems.append(f"GitHub lists another digest for {asset['name']} on the draft than the release manifest names.")
    return problems


def verify(env: Environment, out: Path, recorded: Path, sealed: str) -> dict:
    """`verify` (ADR 0017): read-only. The draft's files as `record` read them back are exactly the
    sealed release manifest's, and what this job can prove for itself from public data holds: the tag
    and the release branch are at the release commit, which is the manifest's base with only the version
    edit, and the read-back package names the version and that commit and carries its manifest."""
    state = read_state(env, out, sealed)
    problems = read_back_problems(state, recorded)
    if problems:
        raise Refused(problems)
    commit, tag, branch = state["commit"], state["tag"], state["branch"]
    refs = remote_refs(env, "refs/heads/main", f"refs/heads/{branch}", f"refs/tags/{tag}")
    for ref in (f"refs/heads/{branch}", f"refs/tags/{tag}"):
        if refs.get(ref) != commit:
            problems.append(f"{ref} is {refs[ref][:8] if refs.get(ref) else 'absent'}, not the release commit {commit[:8]}.")
    if "refs/heads/main" not in refs:
        problems.append("main could not be read.")
    if problems:
        raise Refused(problems)
    git(env, "fetch", "--quiet", env.remote, f"refs/tags/{tag}:refs/tags/{tag}", "refs/heads/main", authenticated=True)
    problems.extend(release_commit_problems(env, commit, state["version"], refs["refs/heads/main"]))
    if git(env, "rev-parse", f"{commit}^") != state["base"]:
        problems.append(f"The release commit's parent is not the base {state['base'][:8]} the release manifest names.")

    # The package as the draft served it: the six files bound to one another, the package naming this
    # version and this commit, and the manifest inside it exactly the commit's.
    with tempfile.TemporaryDirectory() as scratch:
        six = Path(scratch)
        for asset in state["assets"]:
            shutil.copyfile(recorded / RECORDED_FILES / asset["name"], six / asset["name"])
        try:
            package = release_assets.expected_paths(six, tag, commit)[0]
            if packaged_manifest(package) != json.loads(git_show(env, commit, versions.MODULE_MANIFEST)):
                problems.append(f"The manifest inside {package.name} is not the release commit's.")
        except release_assets.Refused as error:
            problems.append(str(error))
        except (KeyError, tarfile.TarError, json.JSONDecodeError):
            problems.append("The read-back package holds no readable signage/ekklesia.module.json.")
    if problems:
        raise Refused(problems)
    return {"tag": tag, "commit": commit, "files": [asset["name"] for asset in release_files(state)]}


# ---------------------------------------------------------------------------------------------------
# The release authorization (ADR 0016 decisions 4 and 5)
# ---------------------------------------------------------------------------------------------------


@dataclass(frozen=True)
class Ekklesia:
    """Ekklesia's release authorization code: the statement, what it must say, and the verifier."""
    script: Path
    bundle_name: str
    manifest_name: str
    predicate_type: str

    @staticmethod
    def load(env: Environment) -> "Ekklesia":
        script = env.workdir / os.environ.get("RELEASE_AUTHORIZATION_SCRIPT", AUTHORIZATION_SCRIPT)
        if not script.is_file():
            raise Refused([f"Ekklesia's release authorization code ({AUTHORIZATION_SCRIPT}, at the commit ci/platform.env "
                           "pins) is not here, so nothing is signed or published. Signage builds and verifies its "
                           "release authorization only with Ekklesia's (ADR 0016 decision 4)."])
        described = Ekklesia(script.resolve(), "", "", "").call("describe", {})
        found = Ekklesia(script.resolve(), str(described.get("bundleName")), str(described.get("manifestName")),
                         str(described.get("predicateType")))
        if found.manifest_name != RELEASE_MANIFEST or found.bundle_name != AUTHORIZATION_BUNDLE:
            raise Refused([f"Ekklesia's release authorization code names other release files than {RELEASE_MANIFEST} "
                           f"and {AUTHORIZATION_BUNDLE}."])
        return found

    def call(self, operation: str, request: dict) -> dict:
        try:
            result = subprocess.run(["node", str(EKKLESIA_BRIDGE), str(self.script), operation],
                                    input=json.dumps(request), capture_output=True, text=True, timeout=BRIDGE_SECONDS)
        except subprocess.TimeoutExpired:
            raise Refused([f"Ekklesia's release authorization code gave no answer in {BRIDGE_SECONDS} s ({operation})."]) from None
        try:
            answer = json.loads(result.stdout.strip().splitlines()[-1])
        except (IndexError, json.JSONDecodeError):
            answer = None
        if not isinstance(answer, dict):
            raise Refused([f"Ekklesia's release authorization code gave no answer ({operation})."])
        if result.returncode != 0 or "error" in answer:
            raise Refused([f"Ekklesia's release authorization code refused ({answer.get('error')}).",
                           *[f"  {problem}." for problem in answer.get("problems") or [] if isinstance(problem, str)]])
        return answer

    def verify(self, env: Environment, version: str, bundle: Path, files: Path) -> dict[str, str]:
        """Verifies the bundle over the release manifest and every other file in `files`, as an
        installer does: with Ekklesia's pinned verifier (`RELEASE_VERIFIER_ARCHIVE`, which the
        workflow acquires from its pin), which reaches only Sigstore's TUF origin."""
        archive = os.environ.get("RELEASE_VERIFIER_ARCHIVE", "").strip()
        if not archive or not Path(archive).is_file():
            raise Refused(["Ekklesia's pinned verifier was not acquired, so the release authorization is not verified."])
        manifest = files / RELEASE_MANIFEST
        assets = sorted(path for path in files.iterdir() if path.name != RELEASE_MANIFEST)
        with tempfile.TemporaryDirectory() as scratch:
            trust = os.environ.get("RELEASE_TRUST_STATE", "").strip() or str(Path(scratch) / "sigstore-trust")
            command = ["node", str(self.script), "verify", "--verifier", archive, "--trust-state", trust,
                       "--repository", env.repository, "--version", version, "--manifest", str(manifest),
                       "--bundle", str(bundle)]
            for asset in assets:
                command += ["--asset", str(asset)]
            try:
                result = subprocess.run(command, stdin=subprocess.DEVNULL, capture_output=True, text=True,
                                        timeout=VERIFY_SECONDS)
            except subprocess.TimeoutExpired:
                raise Refused([f"Ekklesia's pinned verifier gave no answer in {VERIFY_SECONDS} s, so the release "
                               f"authorization of v{version} is not verified."]) from None
        if result.returncode != 0:
            reasons = [line.removeprefix("release-authorization: ").strip()
                       for line in result.stderr.splitlines() if line.startswith("release-authorization: ")]
            raise Refused([f"The release authorization of v{version} does not verify with Ekklesia's pinned verifier "
                           f"({reasons[0] if reasons else 'no reason given'}).", *[f"  {reason}." for reason in reasons[1:]]])
        described: dict[str, str] = {}
        for line in result.stdout.splitlines():
            key, _, value = line.partition("=")
            described.setdefault(key, value)
        if described.get("manifest-sha256") != sha256_file(manifest) or described.get("version") != version:
            raise Refused([f"Ekklesia's verifier verified another release than v{version}'s {RELEASE_MANIFEST}."])
        return described


def authorization_ref(version: str) -> str:
    """The copy of a version's authorization beyond Write's reach (ADR 0016 decision 5)."""
    return f"refs/heads/release-authorization/v{version}"


def held_files(state: dict, out: Path) -> dict[str, bytes]:
    """The files this run's release carries, as `prepare` sealed them: the release manifest and the
    six files it names (`read_state` checked each against it)."""
    return {asset["name"]: (out / ASSETS_DIRECTORY / asset["name"]).read_bytes() for asset in release_files(state)}


def bundle_statement(bundle: bytes) -> dict | None:
    """The statement a Sigstore bundle carries, read without verifying it. It only decides what to
    reuse or refuse: whatever is reused, Ekklesia's verifier checks before anything relies on it."""
    try:
        parsed = json.loads(bundle)
        payload = parsed["dsseEnvelope"]["payload"]
        statement = json.loads(base64.b64decode(payload, validate=True))
    except (json.JSONDecodeError, UnicodeDecodeError, KeyError, TypeError, ValueError):
        return None
    return statement if isinstance(statement, dict) else None


@dataclass(frozen=True)
class Earlier:
    """A release authorization of this version found before signing: what it claims to cover."""
    where: str
    bundle: bytes
    manifest_sha256: str | None
    assets: dict[str, str]


def claim_of(ekklesia: Ekklesia, bundle: bytes, version: str, where: str) -> Earlier | None:
    """What a bundle claims to authorize of `version`, or None when it is not a release authorization
    of that version (the verifier refuses it for the version, so it authorizes nothing of it)."""
    statement = bundle_statement(bundle)
    if statement is None or statement.get("predicateType") != ekklesia.predicate_type:
        return None
    predicate = statement.get("predicate") if isinstance(statement.get("predicate"), dict) else {}
    if predicate.get("version") != version:
        return None
    manifest = predicate.get("manifest") if isinstance(predicate.get("manifest"), dict) else {}
    assets = {str(asset["name"]): str(asset["sha256"]) for asset in predicate.get("assets") or []
              if isinstance(asset, dict) and isinstance(asset.get("name"), str) and isinstance(asset.get("sha256"), str)}
    digest = manifest.get("sha256")
    return Earlier(where, bundle, digest if isinstance(digest, str) else None, assets)


def git_bytes(env: Environment, *args: str) -> bytes:
    result = subprocess.run(["git", *args], cwd=env.workdir, capture_output=True)
    if result.returncode != 0:
        raise RuntimeError(f"git {args[0]} failed")
    return result.stdout


def read_kept_copy(env: Environment, version: str) -> tuple[str, dict[str, bytes]] | None:
    """The version's copy beyond Write's reach, read from the server, or None when none was kept."""
    ref = authorization_ref(version)
    at = remote_refs(env, ref).get(ref)
    if at is None:
        return None
    git(env, "fetch", "--quiet", "--no-tags", env.remote, ref, authenticated=True)
    commit = git(env, "rev-parse", "FETCH_HEAD")
    if commit != at:
        raise Refused([f"What was fetched of {ref} is not the commit the server lists for it."])
    # This tool keeps one parentless commit: anything with history is not a copy it kept.
    if git(env, "rev-list", "--parents", "-n", "1", commit).split() != [commit]:
        raise Refused([f"{ref} is not one parentless commit, so it is not a copy this tool kept. "
                       f"It is never changed. {ONE_AUTHORIZATION}"])
    files: dict[str, bytes] = {}
    for entry in git_bytes(env, "ls-tree", "-z", commit).decode().split("\0"):
        if not entry:
            continue
        match = re.fullmatch(r"100644 blob ([0-9a-f]{40,64})\t(.+)", entry, re.DOTALL)
        if match is None:
            raise Refused([f"{ref} holds something other than plain files, so it is not a copy this tool kept. "
                           f"It is never changed. {ONE_AUTHORIZATION}"])
        files[match.group(2)] = git_bytes(env, "cat-file", "blob", match.group(1))
    return commit, files


def store_listing(env: Environment, digest: str, *, anonymous: bool = False) -> list:
    """The first page of GitHub's attestation store for one subject; none is an empty listing.
    `authorize` reads it with the job's token, which may read attestations. The release App's token
    holds contents only, so `record` reads it without a credential, as anyone may read a public
    repository's attestations; a repository that is not public is a refusal there, never an empty
    store."""
    client = env.github
    if anonymous:
        client = env.github.anonymous()
        seen = github.api(client, "GET", "", accept_404=True)
        if not isinstance(seen, dict) or seen.get("private") is not False:
            raise Refused(["The repository is not public, so its attestation store cannot be read without a "
                           "credential, and nothing is replaced."])
    body = github.api(client, "GET", f"/attestations/sha256:{digest}?per_page={STORE_PAGE}", accept_404=True)
    listed = body.get("attestations") if isinstance(body, dict) else None
    return listed if isinstance(listed, list) else []


def earlier_authorizations(env: Environment, ekklesia: Ekklesia, state: dict,
                           kept: tuple[str, dict[str, bytes]] | None) -> list[Earlier]:
    """Every authorization of this version signed so far (ADR 0016 decision 5): the kept copy first,
    then GitHub's attestation store, looked up by the SHA-256 of the release manifest and of every
    other release file, so it is found whichever run of the version signed it."""
    found: list[Earlier] = []
    if kept is not None:
        bundle = kept[1].get(ekklesia.bundle_name)
        claim = claim_of(ekklesia, bundle, state["version"], "kept copy") if bundle is not None else None
        if claim is None:
            raise Refused([f"{authorization_ref(state['version'])} holds no release authorization of {state['tag']}. "
                           f"It is never changed. {ONE_AUTHORIZATION}"])
        found.append(claim)
    seen: set[str] = set()
    for digest in dict.fromkeys(asset["sha256"] for asset in release_files(state)):
        listed = store_listing(env, digest)
        if len(listed) >= STORE_PAGE:
            raise Refused([f"GitHub's attestation store holds more attestations of one of {state['tag']}'s files than one page shows."])
        for entry in listed:
            data = stored_bundle(entry)
            if data is None:
                continue
            claim = claim_of(ekklesia, data, state["version"], "attestation store")
            if claim is None or sha256_bytes(data) in seen:
                continue
            seen.add(sha256_bytes(data))
            found.append(claim)
    return found


def reused_authorization(state: dict, files: dict[str, bytes], earlier: list[Earlier]) -> Earlier | None:
    """One authorization per version (ADR 0016 decision 5). With none signed, None: `authorize` signs.
    With one that covers exactly these files, that one, the kept copy's first: nothing new is signed.
    Any other refuses, so a version is never authorized for a second release. The bundles are read
    without their signatures here: one that would not verify can only stop a release, never let one
    through."""
    if not earlier:
        return None
    manifest = sha256_bytes(files[RELEASE_MANIFEST])
    assets = {name: sha256_bytes(data) for name, data in files.items() if name != RELEASE_MANIFEST}
    problems: list[str] = []
    reuse = None
    for entry in earlier:
        if entry.manifest_sha256 != manifest:
            problems.append(f"{state['tag']} is already authorized (in the {entry.where}) for another release manifest. "
                            "A version is authorized once, so this run's release is not signed.")
        elif entry.assets != assets:
            problems.append(f"{state['tag']} is already authorized (in the {entry.where}) for this release manifest with "
                            "other files than this run holds. A version is authorized once, so nothing new is signed.")
        elif reuse is None:
            reuse = entry
    if problems or reuse is None:
        raise Refused([*problems, ONE_AUTHORIZATION])
    return reuse


def kept_files(ekklesia: Ekklesia, files: dict[str, bytes], bundle: bytes) -> dict[str, bytes]:
    return {name: data for name, data in {**files, ekklesia.bundle_name: bundle}.items() if name in KEPT_FILES}


def kept_copy_problems(ekklesia: Ekklesia, version: str, kept: tuple[str, dict[str, bytes]], files: dict[str, bytes],
                       bundle: bytes) -> list[str]:
    """The kept copy holds exactly this bundle and this release's manifest, byte for byte."""
    wanted = kept_files(ekklesia, files, bundle)
    held = kept[1]
    same = held.keys() == wanted.keys() and all(sha256_bytes(held[name]) == sha256_bytes(data) for name, data in wanted.items())
    return [] if same else [f"{authorization_ref(version)} keeps another authorization, or other files, than this run's. "
                            f"It is never changed, and nothing else is published for v{version}. {ONE_AUTHORIZATION}"]


def this_runs_release(ekklesia: Ekklesia, state: dict, out: Path,
                      kept: tuple[str, dict[str, bytes]] | None) -> dict[str, bytes]:
    """The files this run's release carries (ADR 0016 decision 5, as ADR 0020 amends it). Once a
    version's authorization is kept, its release manifest is the kept one, whichever run finishes the
    version: a later run's own names its own run, so it is never published. The kept copy is taken only
    when it describes exactly this run's release: a release manifest that says the same of everything
    but the run and what it found about main, so it names the six files this run sealed, each by the
    SHA-256 and size it has here. Those files are always this run's own. Anything else is refused. With
    nothing kept, or a kept copy of this run's own release manifest, every file is this run's own, and
    the kept copy must then hold that manifest."""
    own = held_files(state, out)
    held = kept[1] if kept is not None else None
    if held is None or sha256_bytes(held.get(RELEASE_MANIFEST, b"")) == state["releaseManifest"]["sha256"]:
        return own
    ref = authorization_ref(state["version"])

    def refused(problem: str) -> Refused:
        return Refused([f"{ref} {problem}. It is never changed, and nothing else is published for {state['tag']}. "
                        f"{ONE_AUTHORIZATION}"])

    if RELEASE_MANIFEST not in held:
        raise refused(f"holds no {RELEASE_MANIFEST}")
    theirs = parse_manifest(held[RELEASE_MANIFEST])
    if theirs is None or describes(theirs) != describes(sealed_manifest(out)):
        raise refused(f"keeps another release of {state['tag']} (its version, commits, classification or files differ)")
    if held.keys() != KEPT_FILES:
        raise refused(f"holds other files than the authorization and {RELEASE_MANIFEST}")
    return {**own, RELEASE_MANIFEST: held[RELEASE_MANIFEST]}


def find_authorization(env: Environment, out: Path, sealed: str, *, bundle: Path, predicate: Path, subjects: Path,
                       target: Path) -> dict:
    """`authorize`'s read-only first step, with the job's own token: looks for an earlier authorization
    of the version, in the kept copy and then in GitHub's attestation store. Writes the files the
    release carries to `target`. With none found, writes the predicate and the subject checksums
    `actions/attest` signs; with one of exactly this release, writes its bundle, and nothing is signed."""
    state = read_state(env, out, sealed)
    # A version main's record resolves is never authorized (ADR 0016 decision 7).
    spent = spent_problems(env, state["version"])
    if spent:
        raise Refused(spent)
    ekklesia = Ekklesia.load(env)
    kept = read_kept_copy(env, state["version"])
    files = this_runs_release(ekklesia, state, out, kept)
    reuse = reused_authorization(state, files, earlier_authorizations(env, ekklesia, state, kept))
    if target.exists():
        shutil.rmtree(target)
    target.mkdir(parents=True)
    for name, data in files.items():
        (target / name).write_bytes(data)
    if reuse is not None:
        bundle.parent.mkdir(parents=True, exist_ok=True)
        bundle.write_bytes(reuse.bundle)
        return {"found": True, "where": reuse.where, "manifestSha256": sha256_bytes(files[RELEASE_MANIFEST]),
                "predicateType": ekklesia.predicate_type}

    # The signature names the run's own commit, and Ekklesia's verifier requires that commit to be
    # the release manifest's base: a run at any other commit would sign what no installer accepts.
    run_commit = os.environ.get("GITHUB_SHA", "").strip()
    if run_commit != state["base"]:
        raise Refused([f"This run is at {run_commit[:8] or 'no commit'}, not {state['tag']}'s base {state['base'][:8]}: "
                       "its signature would name another commit than the release manifest, so nothing is signed. "
                       f"main has moved on since {state['tag']} was recorded: re-run the failed jobs of the run "
                       "that recorded it, which runs at its base (docs/releasing.md)."])
    run_id, attempt = os.environ.get("GITHUB_RUN_ID", "").strip(), os.environ.get("GITHUB_RUN_ATTEMPT", "").strip()
    if not re.fullmatch(r"[1-9][0-9]{0,19}", run_id) or not re.fullmatch(r"[1-9][0-9]{0,19}", attempt):
        raise Refused(["GITHUB_RUN_ID and GITHUB_RUN_ATTEMPT must name the run that signs."])
    # Only the run that sealed the release manifest signs it: a rerun keeps the run's number.
    sealed_by = str(json.loads(files[RELEASE_MANIFEST]).get("workflowRun"))
    if sealed_by != run_id:
        raise Refused([f"{RELEASE_MANIFEST} was sealed by workflow run {sealed_by}, not this run, {run_id}: "
                       "only the run that sealed a release manifest signs it, so nothing is signed."])
    built = ekklesia.call("statement", {
        "manifest": base64.b64encode(files[RELEASE_MANIFEST]).decode(),
        "assets": [{"name": name, "sha256": sha256_bytes(data)} for name, data in files.items() if name != RELEASE_MANIFEST],
        "verification": [{"check": check, "result": "pass"} for check in VERIFY_CHECKS],
        "run": {"id": run_id, "attempt": attempt},
    })
    statement = built.get("statement")
    if not isinstance(statement, dict) or statement.get("predicateType") != ekklesia.predicate_type:
        raise Refused(["Ekklesia's release authorization code built no statement."])
    predicate.parent.mkdir(parents=True, exist_ok=True)
    predicate.write_text(json.dumps(statement["predicate"], indent=2, sort_keys=True) + "\n", encoding="utf-8")
    subjects.parent.mkdir(parents=True, exist_ok=True)
    subjects.write_text(str(built.get("subjects")), encoding="utf-8")
    return {"found": False, "where": "", "manifestSha256": sha256_bytes(files[RELEASE_MANIFEST]),
            "predicateType": ekklesia.predicate_type}


def authorization_problems(env: Environment, ekklesia: Ekklesia, bundle: bytes, files: dict[str, bytes]) -> list[str]:
    """The bundle's statement, read without its signature, covers exactly these files. `authorize`
    verified the signature with Ekklesia's verifier before it handed the bundle on at the SHA-256 the
    later job checks."""
    statement = bundle_statement(bundle)
    if statement is None:
        return [f"{ekklesia.bundle_name} carries no statement."]
    assets = [{"name": name, "sha256": sha256_bytes(data)} for name, data in files.items() if name != RELEASE_MANIFEST]
    answer = ekklesia.call("problems", {"statement": statement, "repository": env.repository, "assets": assets,
                                       "manifest": base64.b64encode(files[RELEASE_MANIFEST]).decode()})
    problems = [f"{ekklesia.bundle_name}: {problem}." for problem in answer.get("problems") or [] if isinstance(problem, str)]
    predicate = statement.get("predicate") if isinstance(statement.get("predicate"), dict) else {}
    if len(predicate.get("assets") or []) != len(assets):
        problems.append(f"{ekklesia.bundle_name}: the authorization lists other assets than these.")
    return problems


def handed_on_bundle(out_authorized: Path, ekklesia: Ekklesia) -> bytes:
    """The bundle `authorize` handed on, trusted only at the SHA-256 it reported."""
    expected = os.environ.get("AUTHORIZATION_SHA256", "").strip()
    path = out_authorized / ekklesia.bundle_name
    if not SHA256_HEX.fullmatch(expected) or not path.is_file() or sha256_file(path) != expected:
        raise Refused([f"{ekklesia.bundle_name} is not the release authorization `authorize` verified and handed on."])
    return path.read_bytes()


def branch_rules(env: Environment, ref: str) -> list[dict]:
    """The rules GitHub applies to a branch, each naming its ruleset."""
    rules = github.api(env.github, "GET", f"/rules/branches/{ref.removeprefix('refs/heads/')}") or []
    return [rule for rule in rules if isinstance(rule, dict)] if isinstance(rules, list) else []


def moment_of(value: object) -> datetime.datetime | None:
    """The moment one of GitHub's times names, or None when it names none. GitHub writes a ruleset's times
    in the reader's time zone: an administrator may read `10:59:23.088-06:00` where the release App reads
    `16:59:23.088Z`, the same moment. So they are compared as moments, never as text."""
    try:
        moment = datetime.datetime.fromisoformat(value) if isinstance(value, str) else None
    except ValueError:
        return None
    return moment if moment is not None and moment.tzinfo is not None else None


def verify_rulesets(env: Environment, app_id: int | None) -> tuple[list[dict], list[str]]:
    """`release.py rulesets`, run by a repository administrator, the only credential GitHub shows who may
    bypass a ruleset (the release App's sees only whether it may itself). Reads the rulesets that
    protect `release-authorization/v*` and returns the record `finalize` trusts: each ruleset whose
    creation rule only the release App bypasses, or whose update and deletion rules nobody bypasses, with
    the time GitHub last changed it, in UTC. Problems instead when they do not protect the kept copy as ADR 0016
    decision 5 needs."""
    if app_id is None:
        return [], ["RELEASE_APP_ID must be the release App's numeric ID."]
    ref = authorization_ref("*")
    try:
        rules = branch_rules(env, authorization_ref("0.0.0"))
    except github.ServerError:
        return [], [f"The rules that protect {ref} could not be read."]
    record: list[dict] = []
    problems: list[str] = []
    kinds = {kind for kind, _ in KEPT_COPY_RULES}
    for ruleset_id in dict.fromkeys(rule.get("ruleset_id") for rule in rules):
        restricts = {rule.get("type") for rule in rules if rule.get("ruleset_id") == ruleset_id} & kinds
        if type(ruleset_id) is not int or not restricts:
            continue
        try:
            ruleset = github.api(env.github, "GET", f"/rulesets/{ruleset_id}")
        except github.ServerError:
            ruleset = None
        if not isinstance(ruleset, dict):
            problems.append(f"Ruleset {ruleset_id}, which protects {ref}, could not be read.")
            continue
        named = f'Ruleset "{ruleset.get("name")}"'
        bypass = ruleset.get("bypass_actors")
        if not isinstance(bypass, list):
            problems.append(f"This credential is not shown who may bypass {named}: run this with a repository "
                            "administrator's.")
            continue
        changed_at = moment_of(ruleset.get("updated_at"))
        if changed_at is None:
            problems.append(f"GitHub does not say when {named} was last changed.")
            continue
        only_app = len(bypass) == 1 and isinstance(bypass[0], dict) and bypass[0].get("actor_type") == "Integration" \
            and bypass[0].get("actor_id") == app_id
        holds = sorted(kind for kind in restricts if (only_app if kind == "creation" else not bypass))
        if holds:
            # In UTC, so the record is the same whoever prints it, wherever they are.
            in_utc = changed_at.astimezone(datetime.timezone.utc).isoformat(timespec="milliseconds")
            record.append({"id": ruleset_id, "updatedAt": in_utc.replace("+00:00", "Z"), "holds": holds})
    held = {kind for entry in record for kind in entry["holds"]}
    if "creation" not in held:
        problems.append(f"No ruleset stops anyone but the release App creating {ref}: one restricting creation, "
                        "with the release App as its only bypass actor, is needed.")
    for kind, what in KEPT_COPY_RULES[1:]:
        if kind not in held:
            problems.append(f"No ruleset that nobody may bypass stops anyone {what} {ref}.")
    return record, problems


def verified_rulesets() -> dict[int, dict] | None:
    """The record `release.py rulesets` printed, as the release environment holds it, or None."""
    raw = os.environ.get("RELEASE_AUTHORIZATION_RULESETS", "").strip()
    try:
        listed = json.loads(raw) if raw else None
    except json.JSONDecodeError:
        return None
    if not isinstance(listed, list) or not listed:
        return None
    kinds = {kind for kind, _ in KEPT_COPY_RULES}
    record: dict[int, dict] = {}
    for entry in listed:
        if not isinstance(entry, dict) or type(entry.get("id")) is not int or moment_of(entry.get("updatedAt")) is None \
                or not isinstance(entry.get("holds"), list) or not set(entry["holds"]) <= kinds:
            return None
        record[entry["id"]] = entry
    return record


def kept_copy_rule_problems(env: Environment, version: str) -> list[str]:
    """Whether the version's kept copy is protected as ADR 0016 decision 5 requires, before anything is
    kept or published: rules a repository administrator verified stop anyone but the release App
    creating it and stop anyone updating or deleting it, and each is unchanged since. Only an
    administrator is shown who may bypass a ruleset, so the release trusts what the administrator
    verified as long as GitHub says the ruleset has not changed since; the release App's own
    credential is shown that it cannot bypass the update and deletion rules."""
    ref = authorization_ref(version)
    record = verified_rulesets()
    if record is None:
        return [f"No repository administrator has verified the rulesets that protect {ref}. {VERIFY_RULESETS}"]
    try:
        rules = branch_rules(env, ref)
    except github.ServerError:
        return [f"The rules that protect {ref} could not be read."]
    views: dict[int, object] = {}
    changed: list[str] = []
    held: set[str] = set()
    for rule in rules:
        kind, ruleset_id = rule.get("type"), rule.get("ruleset_id")
        entry = record.get(ruleset_id) if type(ruleset_id) is int else None
        if entry is None or kind not in entry["holds"]:
            continue
        if ruleset_id not in views:
            try:
                views[ruleset_id] = github.api(env.github, "GET", f"/rulesets/{ruleset_id}")
            except github.ServerError:
                views[ruleset_id] = None
        ruleset = views[ruleset_id]
        if not isinstance(ruleset, dict):
            continue
        if moment_of(ruleset.get("updated_at")) != moment_of(entry["updatedAt"]):
            named = f'Ruleset "{ruleset.get("name")}" changed after a repository administrator verified it.'
            if named not in changed:
                changed.append(named)
            continue
        if kind != "creation" and ruleset.get("current_user_can_bypass") != "never":
            continue
        held.add(kind)
    problems = list(changed)
    if "creation" not in held:
        problems.append(f"No verified ruleset stops anyone but the release App creating {ref} (ADR 0016 decision 5).")
    for kind, what in KEPT_COPY_RULES[1:]:
        if kind not in held:
            problems.append(f"No verified ruleset that nobody may bypass stops anyone {what} {ref} (ADR 0016 decision 5).")
    return [*problems, VERIFY_RULESETS] if problems else []


def push_refusal(answer: str) -> str:
    """Why a push failed, to follow what could not be done: by the code GitHub gave, or that it gave none
    this tool knows."""
    return next((f": GitHub refused the push, because {why}" for code, why in PUSH_REFUSALS.items() if code in answer),
                " (the push failed, and GitHub gave no reason this tool knows)")


def keep_authorization(env: Environment, ekklesia: Ekklesia, state: dict, files: dict[str, bytes], bundle: bytes) -> str:
    """`finalize`, before anything is published: the bundle and the release manifest it signed, in one
    parentless commit on `release-authorization/v<version>` (ADR 0020), which only the release App
    creates and nobody updates or deletes. Its protection is checked first, whether the copy is kept
    now or was kept before, so nothing is published from a copy that is no longer protected. A copy
    already kept must hold exactly these two files; it is never changed."""
    version = state["version"]
    ref = authorization_ref(version)
    problems = kept_copy_rule_problems(env, version)
    if problems:
        raise Refused([*problems, "Nothing was kept or published."])
    kept = read_kept_copy(env, version)
    if kept is not None:
        problems = kept_copy_problems(ekklesia, version, kept, files, bundle)
        if problems:
            raise Refused(problems)
        return kept[0]
    with tempfile.TemporaryDirectory() as scratch:
        entries = []
        for name, data in sorted(kept_files(ekklesia, files, bundle).items()):
            path = Path(scratch) / name
            path.write_bytes(data)
            entries.append(f"100644 blob {git(env, 'hash-object', '-w', str(path))}\t{name}")
    tree = git(env, "mktree", stdin="\n".join(entries) + "\n")
    commit = git(env, "commit-tree", tree, "-m", f"Release authorization of {state['tag']}\n\n"
                 f"{RELEASE_MANIFEST} sha256:{state['releaseManifest']['sha256']}", extra=RELEASE_AUTHOR)
    why = ""
    try:
        git(env, "push", "--quiet", env.remote, f"{commit}:{ref}", authenticated=True)
    except RuntimeError as error:
        # Kept already by an attempt GitHub had not finished answering, or refused: read what is there.
        why = push_refusal(str(error))
    kept = read_kept_copy(env, version)
    if kept is None:
        raise Refused([f"{ref} could not be created{why}, so the authorization is not kept and nothing is published."])
    problems = kept_copy_problems(ekklesia, version, kept, files, bundle)
    if problems:
        raise Refused(problems)
    return kept[0]


def make_latest(version: str, prerelease: bool, current_tag: str | None) -> str:
    """GitHub's latest release moves forward only, never to a pre-release."""
    if prerelease:
        return "false"
    current = versions.parse(current_tag[1:]) if current_tag and current_tag.startswith("v") else None
    if current is None:
        return "true"
    return "true" if versions.parse(version) > current else "false"  # type: ignore[operator]


def published_problems(env: Environment, seen: dict | None, state: dict, prerelease: bool, files: list[dict],
                       save: Path | None = None) -> list[str]:
    """What is wrong with the release as anyone reads it, or nothing: published and immutable, the
    release manifest's classification, and exactly `files`, read back byte for byte without a
    credential (and kept in `save`, as anyone read them)."""
    tag = state["tag"]
    if seen is None or seen.get("draft"):
        return [f"Release {tag} is not published."]
    problems = []
    if seen.get("immutable") is not True:
        problems.append(f"Release {tag} is not immutable.")
    if bool(seen.get("prerelease")) != prerelease:
        problems.append(f"Release {tag}'s pre-release flag is not {prerelease}, which its {RELEASE_MANIFEST} states.")
    attached = seen.get("assets") or []
    extra = sorted({asset.get("name") for asset in attached} - {asset["name"] for asset in files})
    if extra:
        problems.append(f"Release {tag} holds files this release did not build: {extra}.")
    downloads = []
    for asset in files:
        found = [entry for entry in attached if entry.get("name") == asset["name"]]
        if len(found) != 1 or found[0].get("digest") != f"sha256:{asset['sha256']}":
            problems.append(f"{asset['name']} on the published release is missing or not the verified file.")
        else:
            downloads.append((asset, str(found[0].get("browser_download_url"))))
    if problems:
        return problems  # nothing is downloaded until GitHub reports everything else settled
    for asset, url in downloads:
        try:
            data = github.anonymous_bytes(env.github, url)
            public = sha256_bytes(data)
        except github.ServerError as error:
            problems.append(f"{asset['name']} could not be downloaded as anyone would: {error}")
            continue
        if public != asset["sha256"]:
            problems.append(f"{asset['name']} as published has other bytes than the artifact.")
        elif save is not None:
            save.mkdir(parents=True, exist_ok=True)
            (save / asset["name"]).write_bytes(data)
    return problems


def finalize(env: Environment, out: Path, actors: Actors, settle: Settle, sealed: str, authorized: Path) -> dict:
    if not env.token:
        raise Refused(["Finalizing a release needs a credential."])
    problems = actor_problems(env, actors)
    if problems:
        raise Refused(problems)
    state = read_state(env, out, sealed)
    # A version main's record resolves is never kept or published (ADR 0016 decision 7).
    spent = spent_problems(env, state["version"])
    if spent:
        raise Refused(spent)
    # The classification is the release manifest's, never an input or a later edit of the draft.
    prerelease = sealed_manifest(out)["prerelease"] is True
    refs = verified_against_main(env, state, out)

    # The branch and the tag, made by `record`, are exactly the release commit. Neither is moved.
    for ref in (f"refs/heads/{state['branch']}", f"refs/tags/{state['tag']}"):
        at = refs.get(ref)
        if at != state["commit"]:
            raise Refused([f"{ref} does not exist: the release was never recorded. Run the release again." if at is None
                           else f"{ref} is at {at[:8]}, not the release commit {state['commit'][:8]}. It is never moved."])

    published, drafts = releases_for_tag(github.list_releases(env.github), state["tag"])
    if published is None and len(drafts) > 1:
        raise Refused([f"{len(drafts)} draft releases name {state['tag']}. Delete all but one on GitHub, then run again."])
    release = published or (drafts[0] if drafts else None)
    if release is None:
        raise Refused([f"There is no release prepared for {state['tag']}: run the release again, so `record` prepares it."])

    # Before anything is published: the bundle `authorize` verified covers exactly this release, and it
    # and the release manifest it signed are kept where Write cannot reach them (ADR 0020).
    ekklesia = Ekklesia.load(env)
    bundle = handed_on_bundle(authorized, ekklesia)
    # This run's own files, with, once the version is kept, the kept release manifest of exactly this release.
    files = this_runs_release(ekklesia, state, out, read_kept_copy(env, state["version"]))
    carried = files[RELEASE_MANIFEST]
    if os.environ.get("AUTHORIZED_MANIFEST_SHA256", "").strip() != sha256_bytes(carried):
        raise Refused([f"`authorize` handed on an authorization of another {RELEASE_MANIFEST} than this release carries."])
    problems = authorization_problems(env, ekklesia, bundle, files)
    if problems:
        raise Refused(problems)
    kept = keep_authorization(env, ekklesia, state, files, bundle)
    published_files = [*state["assets"],
                       {"name": RELEASE_MANIFEST, "sha256": sha256_bytes(carried), "size": len(carried)},
                       {"name": AUTHORIZATION_BUNDLE, "sha256": sha256_bytes(bundle), "size": len(bundle)}]
    # A new run of a kept version replaces its own release manifest on the draft with the kept one.
    ready = ensure_assets(env, release["id"], state, out, renew_manifest=True, files=published_files,
                          held={**files, AUTHORIZATION_BUNDLE: bundle})

    # Publish it, moving GitHub's latest release forward only.
    if ready.get("draft"):
        latest = github.api(env.github, "GET", "/releases/latest", accept_404=True)
        github.api(env.github, "PATCH", f"/releases/{release['id']}", draft_edit(state, {
            "draft": False,
            "make_latest": make_latest(state["version"], prerelease,
                                       latest.get("tag_name") if isinstance(latest, dict) else None),
            "prerelease": prerelease,
        }))

    # Read it back as anyone would, until GitHub reports it published and immutable, then verify its
    # authorization over what anyone downloads, as an installer does.
    verdict: list[str] = []
    seen: dict | None = None
    with tempfile.TemporaryDirectory() as scratch:
        public = Path(scratch) / "published"
        for attempt in range(1, settle.attempts + 1):
            try:
                found = github.api(env.github.anonymous(), "GET", f"/releases/tags/{state['tag']}", accept_404=True)
                seen = found if isinstance(found, dict) else None
            except github.ServerError:
                seen = None
            if public.exists():
                shutil.rmtree(public)
            verdict = published_problems(env, seen, state, prerelease, published_files, save=public)
            if not verdict or attempt == settle.attempts:
                break
            time.sleep(settle.interval)
        if verdict:
            raise Refused(verdict)
        downloaded_bundle = public / AUTHORIZATION_BUNDLE
        covered = Path(scratch) / "covered"
        covered.mkdir()
        for name in files:
            shutil.copyfile(public / name, covered / name)
        ekklesia.verify(env, state["version"], downloaded_bundle, covered)
    return {
        "status": "released",
        "version": state["version"],
        "tag": state["tag"],
        "commit": state["commit"],
        "branch": state["branch"],
        "prerelease": prerelease,
        "assets": [asset["name"] for asset in published_files],
        "releaseManifestSha256": sha256_bytes(carried),
        "from": "this run" if sha256_bytes(carried) == state["releaseManifest"]["sha256"] else "kept copy",
        "authorizationSha256": sha256_bytes(bundle),
        "keptCopy": f"{authorization_ref(state['version'])}@{kept}",
        "releaseUrl": f"{env.server}/{env.repository}/releases/tag/{state['tag']}",
    }


# ---------------------------------------------------------------------------------------------------
# abandon
# ---------------------------------------------------------------------------------------------------


def abandon(env: Environment, actors: Actors, version: str, *, dry_run: bool) -> dict:
    """Deletes the drafts of a version main's record resolves, with the release App's token (ADR 0016
    decisions 3 and 7). Refused unless main's record lists the version and every line of it holds,
    with the drafts this token sees: no published release names a recorded version, and an `abandoned`
    one has no authorization anywhere. The tag, the release branch and any kept copy stay, so the
    version stays spent. Deleting a draft resolves nothing by itself: the record does, and an
    `unavailable` version's record holds on main alone, so its draft can go. It deletes, so it is never
    a dry run."""
    if dry_run:
        raise Refused(["Abandon deletes the version's draft release, and a dry run changes nothing: run Abandon without Dry run."])
    if not env.token:
        raise Refused(["Abandoning a release needs a credential."])
    problems = actor_problems(env, actors)
    if versions.parse(version) is None:
        problems.append(f'"{version}" is not a release version. Use MAJOR.MINOR.PATCH, such as 0.3.0: no "v", no suffix.')
    if problems:
        raise Refused(problems)
    tag = f"v{version}"
    main = main_commit(env)
    records, problems = record_at(env, main)
    entry = recorded_as(records, version)
    if entry is None:
        problems.append(f"{version} is not recorded in {UNFINISHED_RELEASES_FILE} on main. Record it there first, "
                        'through a reviewed pull request: "abandoned" when it was never authorized, or "unavailable" '
                        f"with its authorization bundle and release manifest when it was. {ONE_RELEASE_AT_A_TIME}")
    refs = remote_refs(env, "refs/tags/v*", "refs/heads/release/v*", "refs/heads/release-authorization/v*")
    releases = github.list_releases(env.github)
    # Every line of the record must hold, not only this version's: a record that does not is corrected
    # first. An `abandoned` version's drafts are checked for an authorization before any is deleted.
    problems.extend(record_problems(env, Code(env), refs, releases, records, lambda path: file_at(env, main, path),
                                    drafts_visible=True))
    if problems or entry is None:
        raise Refused(problems)
    _, drafts = releases_for_tag(releases, tag)
    for draft in drafts:
        github.api(env.github, "DELETE", f"/releases/{draft['id']}")
    published, left = releases_for_tag(github.list_releases(env.github), tag)
    if published is not None or left:
        raise Refused([f"GitHub still lists a release of {tag} after its drafts were deleted. Look at it, then run "
                       "abandon again."])
    return {"version": version, "tag": tag, "resolution": entry.resolution, "deleted": len(drafts)}


# ---------------------------------------------------------------------------------------------------
# The command line
# ---------------------------------------------------------------------------------------------------


def write_outputs(values: dict[str, str]) -> None:
    target = os.environ.get("GITHUB_OUTPUT")
    if target:
        with open(target, "a", encoding="utf-8") as handle:
            for key, value in values.items():
                handle.write(f"{key}={value}\n")


COMMANDS = {"actors", "plan", "commit", "check", "seal", "record", "verify", "authorization", "finalize", "abandon",
            "rulesets"}
AUTHORIZATION_USAGE = ("usage: release.py authorization find --bundle FILE --predicate FILE --subjects FILE --files DIR"
                       " | authorization verify --bundle FILE --files DIR")


def options(argv: list[str], required: tuple[str, ...]) -> dict[str, Path]:
    """`--name value` pairs: exactly the required ones, each once."""
    found: dict[str, Path] = {}
    if len(argv) % 2 != 0:
        raise Refused([AUTHORIZATION_USAGE])
    for flag, value in zip(argv[::2], argv[1::2]):
        name = flag.removeprefix("--")
        if not flag.startswith("--") or name not in required or name in found or not value:
            raise Refused([AUTHORIZATION_USAGE])
        found[name] = Path(value)
    if set(found) != set(required):
        raise Refused([AUTHORIZATION_USAGE])
    return found


def main(argv: list[str]) -> int:
    try:
        if not argv or argv[0] not in COMMANDS:
            raise Refused(["usage: release.py <actors|plan|commit|check|seal ASSETS|record|verify|authorization find|authorization verify|finalize|abandon|rulesets> (inputs come from the environment)"])
        command = argv[0]
        if command == "actors":
            # Before any credential is used: a writer who re-runs a maintainer's run is refused here.
            problems = actor_problems(Environment("", "", "", "", None, Path.cwd()), Actors.from_process())
            if problems:
                raise Refused(problems)
            print("Who started this run and who triggered this attempt are listed maintainers.")
            return 0
        env = Environment.from_process()
        out = env.workdir / os.environ.get("RELEASE_PREPARED", OUTPUT_DIRECTORY)
        recorded = env.workdir / os.environ.get("RELEASE_RECORDED", RECORDED_DIRECTORY)
        sealed = os.environ.get("RELEASE_MANIFEST_SHA256", "").strip()
        authorized = env.workdir / os.environ.get("RELEASE_AUTHORIZED", AUTHORIZED_DIRECTORY)
        if command == "plan":
            planned = plan(env)
            out.mkdir(parents=True, exist_ok=True)
            (out / PLAN_FILE).write_text(json.dumps(planned, indent=2) + "\n", encoding="utf-8")
            print(f"Release {planned['tag']}: {planned['mode']}{' (dry run)' if planned['dryRun'] else ''} from {planned['base'][:12]}; notes: {planned['notes']['source']}.")
            print(f"CI passed: {planned['ciEvidence'] or 'not shown (a dry run on another branch)'}.")
            for warning in planned["warnings"]:
                print(f"warning: {warning}")
            write_outputs({"mode": "dry-run" if planned["dryRun"] else "release", "version": planned["version"]})
        elif command == "commit":
            planned = json.loads((out / PLAN_FILE).read_text(encoding="utf-8"))
            committed = make_commit(env, planned, out)
            (out / COMMIT_FILE).write_text(json.dumps(committed, indent=2) + "\n", encoding="utf-8")
            print(f"Release commit {committed['commit']} ({'new' if committed['created'] else 'recorded'}); changed: {', '.join(committed['changed']) or 'nothing new'}.")
            write_outputs({"commit": committed["commit"]})
        elif command == "check":
            planned = json.loads((out / PLAN_FILE).read_text(encoding="utf-8"))
            committed = json.loads((out / COMMIT_FILE).read_text(encoding="utf-8"))
            check_checkout(env, planned["version"], committed["commit"])
            print(f"Every versioned file of {committed['commit'][:12]} states {planned['version']}.")
        elif command == "seal":
            if len(argv) != 2:
                raise Refused(["usage: release.py seal ASSETS"])
            planned = json.loads((out / PLAN_FILE).read_text(encoding="utf-8"))
            committed = json.loads((out / COMMIT_FILE).read_text(encoding="utf-8"))
            state = seal(env, planned, committed, Path(argv[1]), out)
            print(f"Sealed {state['tag']}: {len(state['assets'])} assets from {state['commit'][:12]}, "
                  f"described by {RELEASE_MANIFEST} (SHA-256 {state['releaseManifest']['sha256']}).")
            write_outputs({"release_manifest_sha256": state["releaseManifest"]["sha256"]})
        elif command == "record":
            result = record(env, out, Actors.from_process(), app_id_from_process(), Settle.from_process(5, 1000),
                            sealed, recorded)
            print(f"Recorded: the release branch {result['branch']}, the tag {result['tag']}; draft release #{result['draftId']} holds every verified asset, read back for `verify`.")
        elif command == "verify":
            verified = verify(env, out, recorded, sealed)
            print(f"Verified {verified['tag']} at {verified['commit']}: the draft's {len(verified['files'])} files are the sealed release manifest's, "
                  "and the tag, the branch, the release commit and the package hold.")
        elif command == "authorization" and argv[1:2] == ["find"]:
            given = options(argv[2:], ("bundle", "predicate", "subjects", "files"))
            found = find_authorization(env, out, sealed, bundle=given["bundle"], predicate=given["predicate"],
                                       subjects=given["subjects"], target=given["files"])
            print(f"An authorization of this release was found in the {found['where']}: it is handed on, and nothing is signed."
                  if found["found"] else "No authorization of this version exists: the statement to sign is written.")
            # The predicate type `actions/attest` signs under is Ekklesia's, as its code states it.
            write_outputs({"found": "true" if found["found"] else "false", "manifest_sha256": found["manifestSha256"],
                           "predicate_type": found["predicateType"]})
        elif command == "authorization" and argv[1:2] == ["verify"]:
            given = options(argv[2:], ("bundle", "files"))
            state = read_state(env, out, sealed)
            verified = Ekklesia.load(env).verify(env, state["version"], given["bundle"], given["files"])
            digest = sha256_file(given["bundle"])
            print(f"The release authorization of {verified.get('tag')} verifies with Ekklesia's pinned verifier "
                  f"over {RELEASE_MANIFEST} (SHA-256 {verified.get('manifest-sha256')}) and every other file.")
            write_outputs({"authorization_sha256": digest})
        elif command == "authorization":
            raise Refused([AUTHORIZATION_USAGE])
        elif command == "abandon":
            result = abandon(env, Actors.from_process(), os.environ.get("RELEASE_VERSION", "").strip(),
                             dry_run=os.environ.get("RELEASE_DRY_RUN", "").strip().lower() in ("true", "1", "yes"))
            deleted = result["deleted"]
            print(f"{result['tag']} is recorded {result['resolution']} ({UNFINISHED_RELEASES_FILE}): {deleted} draft "
                  f"release{'' if deleted == 1 else 's'} deleted. Its tag and release branch stay, and the version is "
                  "spent: release the next one.")
        elif command == "rulesets":
            # A repository administrator's step, never the workflow's: only the value goes to stdout.
            verified, problems = verify_rulesets(env, app_id_from_process())
            if problems:
                raise Refused(problems)
            for entry in verified:
                print(f"Ruleset {entry['id']} stops {', '.join(entry['holds'])} as ADR 0016 decision 5 needs "
                      f"(last changed {entry['updatedAt']}).", file=sys.stderr)
            print(f"Set the release environment's variable {VERIFIED_RULESETS_SETTING} to the line below.", file=sys.stderr)
            print(json.dumps(verified, separators=(",", ":")))
        else:
            report = finalize(env, out, Actors.from_process(), Settle.from_process(12, 5000), sealed, authorized)
            (out / "release-report.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
            print(f"Released {report['tag']} at {report['commit']}.\nRelease: {report['releaseUrl']}")
        return 0
    except Refused as refusal:
        print(str(refusal), file=sys.stderr)
        return 1
    except (RuntimeError, OSError, KeyError, json.JSONDecodeError) as error:
        print(f"The release stopped: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
