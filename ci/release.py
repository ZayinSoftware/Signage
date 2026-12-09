#!/usr/bin/env python3
"""One Signage release, as a handful of idempotent phases the `Release Signage` workflow runs in order.

Modelled on Ekklesia's `scripts/release.ts` (platform ADR 0070, ADR 0108), for Signage's own
repository, version, and artifacts (ADR 0016). Every phase decides what to do from what already
exists, never from what a previous run intended, so a failed or interrupted release is finished by
running it again with the same version.

  actors    Who started the run and who triggered this attempt must both be listed maintainers. Every
            job that is handed a credential checks this first.
  plan      Read-only. Authorizes the caller, validates the version, reads every tag, release, branch,
            CI check and ruleset it depends on, and decides `fresh` or `resume`.
  commit    Builds (or, on resume, re-verifies) the release commit: main's tip with only the version
            edit applied (`ci/release_version.py`). Nothing is pushed. Writes a bundle holding it.
  check     Run in a checkout of the release commit: every versioned file states the version.
  seal      Checks the release bundle the gate built from that commit (six files, the package naming
            the version and that commit, its manifest exactly the commit's), and seals the release
            manifest: what the release is, which every later job checks against its SHA-256.
  record    The release App's token. Re-verifies everything, then prepares a DRAFT GitHub release and
            pushes `release/v<version>` and the tag `v<version>` at the release commit, and attaches
            every asset and the release manifest, reading each back. Hands on the bytes it read back.
  verify    Read-only (ADR 0017). Checks the bytes `record` read back from the draft against the sealed
            release manifest, and checks again from public data what it can prove itself: the tag and
            the branch, the release commit, and the package.
  finalize  The release App's token. Verifies the branch, the tag and the draft again, publishes the
            release as the release manifest classifies it, and reads it back anonymously until GitHub
            reports it published and immutable with every file's exact bytes.

The release commit is never written to `main` (it is protected): it lives on `release/v<version>` and
under the tag. `main` states `0.0.0-development` and nothing follows a release (ADR 0010): released
versions come only from the tags and the published releases. Nothing here forces, deletes, moves,
or overwrites a ref, a release asset, or a tag. Inputs arrive as environment variables, never as shell.
"""

from __future__ import annotations

import base64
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


def maintainers(text: str) -> list[str]:
    return [line.split("#", 1)[0].strip() for line in text.splitlines() if line.split("#", 1)[0].strip()]


def classify(version: str, tag_commit: str | None, branch_commit: str | None,
             published: dict | None) -> tuple[str, list[str]]:
    """A version is only ever `fresh` (nothing of it exists) or a `resume` of a release this automation
    began (its `release/v<version>` branch exists, and everything else agrees with it). Anything else is
    a version someone else used: refused, never overwritten. `published` is the tag's published
    release, if any."""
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
    refs = remote_refs(env, "refs/tags/v*", f"refs/heads/{branch}", "refs/heads/main")
    tags = [name.removeprefix("refs/tags/v") for name in refs if name.startswith("refs/tags/v")]
    tag_commit = refs.get(f"refs/tags/{tag}")
    branch_commit = refs.get(f"refs/heads/{branch}")
    main_tip = refs.get("refs/heads/main")
    releases = github.list_releases(env.github)
    published, drafts = releases_for_tag(releases, tag)
    mode, state_problems = classify(version, tag_commit, branch_commit, published)
    problems.extend(state_problems)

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

    # 4. Is it a version that may be released? Released versions come from the tags and the published
    #    releases only, never from main's files (ADR 0010). On resume, the version's own traces are not
    #    "existing".
    known = [value for value in tags if value != version]
    known.extend(value for value in (entry.get("tag_name", "").removeprefix("v")
                                     for entry in releases if not entry.get("draft")) if value != version)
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


def seal(env: Environment, planned: dict, committed: dict, assets: Path, out: Path) -> dict:
    """The bundle the gate built from the release commit: exactly the six release files (verified by
    `release-assets.py`), the package naming this version and this commit, and the manifest inside it
    exactly the release commit's, so its version and its Ekklesia compatibility are what was released."""
    tag, commit = planned["tag"], committed["commit"]
    if planned.get("ciRecord") is None and not planned["dryRun"]:
        raise Refused(["The plan holds no CI evidence for the base commit, so no release manifest is made."])
    try:
        files = release_assets.expected_paths(assets, tag, commit)
    except release_assets.Refused as error:
        raise Refused([str(error)]) from None
    package = files[0]
    problems = []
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


def earlier_manifest(env: Environment, release: dict, state: dict, out: Path) -> dict | None:
    """The release manifest an earlier run of this release left on the draft, when it is not this run's.
    A new run seals its own, naming its own run; it replaces the earlier one only when both describe
    the same release: the version, commits, classification and files. Any other is refused here, before
    anything is written, and is never replaced."""
    found = [asset for asset in release.get("assets") or [] if asset.get("name") == RELEASE_MANIFEST]
    if len(found) != 1 or asset_sha256(env, found[0]) == state["releaseManifest"]["sha256"]:
        return None
    earlier = parse_manifest(github.asset_bytes(env.github, found[0]["id"]))
    ours = sealed_manifest(out)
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


def ensure_assets(env: Environment, release_id: int, state: dict, out: Path, *, renew_manifest: bool = False) -> dict:
    """Every sealed file is on the release exactly once with exactly its bytes; missing ones are
    uploaded to a draft, and anything else on the release is a stop, in the release as it is after the
    uploads too, which is what `finalize` publishes. Nothing is ever replaced or deleted, except, with
    `renew_manifest` (`record`), an earlier run's release manifest of the same release on a draft. Two
    runs uploading the same file at once is not a failure: GitHub keeps one, and its bytes are what is
    checked."""
    release = github.release_by_id(env.github, release_id)
    if release is None:
        raise Refused(["The draft release disappeared."])
    files = release_files(state)
    present = [asset.get("name") for asset in release.get("assets") or []]
    wanted = {asset["name"] for asset in files}
    problems = unbuilt_files(release, wanted)
    if problems:
        raise Refused(problems)
    earlier = earlier_manifest(env, release, state, out) if renew_manifest and release.get("draft") else None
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
            github.upload_asset(env.github, release_id, asset["name"],
                                (out / ASSETS_DIRECTORY / asset["name"]).read_bytes())
        except github.ServerError as error:
            if error.code != "already_exists":
                raise
    after = github.release_by_id(env.github, release_id)
    if after is None:
        raise Refused(["The draft release disappeared."])
    # Someone with Write can attach a file while this run uploads: the whole inventory is checked
    # again, not only the sealed names, so nothing unbuilt is ever published with the release.
    problems = unbuilt_files(after, wanted)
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
                             {"prerelease": state["prerelease"]} if keep else fields)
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
    refs = remote_refs(env, "refs/heads/main", "refs/heads/release/v*", "refs/tags/v*")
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
    problems = unbuilt_files(release, {asset["name"] for asset in release_files(state)})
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
    published, drafts = releases_for_tag(github.list_releases(env.github), state["tag"])
    _, state_problems = classify(state["version"], refs.get(tag_ref), refs.get(branch_ref), published)
    problems.extend(state_problems)
    if published is not None and not state_problems:
        problems.append(f"Release {state['tag']} is already published, so it is not this run's draft.")
    if problems:
        raise Refused(problems)
    if len(drafts) == 1:
        earlier_manifest(env, drafts[0], state, out)  # another release's manifest stops the run here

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
    github.api(env.github, "PATCH", f"/releases/{draft['id']}", {"target_commitish": state["commit"]})
    ready = ensure_assets(env, draft["id"], state, out, renew_manifest=True)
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


def make_latest(version: str, prerelease: bool, current_tag: str | None) -> str:
    """GitHub's latest release moves forward only, never to a pre-release."""
    if prerelease:
        return "false"
    current = versions.parse(current_tag[1:]) if current_tag and current_tag.startswith("v") else None
    if current is None:
        return "true"
    return "true" if versions.parse(version) > current else "false"  # type: ignore[operator]


def published_problems(env: Environment, seen: dict | None, state: dict, prerelease: bool) -> list[str]:
    """What is wrong with the release as anyone reads it, or nothing: published and immutable, the
    release manifest's classification, and exactly the sealed files, read back byte for byte without a
    credential."""
    tag = state["tag"]
    if seen is None or seen.get("draft"):
        return [f"Release {tag} is not published."]
    problems = []
    if seen.get("immutable") is not True:
        problems.append(f"Release {tag} is not immutable.")
    if bool(seen.get("prerelease")) != prerelease:
        problems.append(f"Release {tag}'s pre-release flag is not {prerelease}, which its {RELEASE_MANIFEST} states.")
    files = release_files(state)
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
            public = sha256_bytes(github.anonymous_bytes(env.github, url))
        except github.ServerError as error:
            problems.append(f"{asset['name']} could not be downloaded as anyone would: {error}")
            continue
        if public != asset["sha256"]:
            problems.append(f"{asset['name']} as published has other bytes than the artifact.")
    return problems


def finalize(env: Environment, out: Path, actors: Actors, settle: Settle, sealed: str) -> dict:
    if not env.token:
        raise Refused(["Finalizing a release needs a credential."])
    problems = actor_problems(env, actors)
    if problems:
        raise Refused(problems)
    state = read_state(env, out, sealed)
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
    ready = ensure_assets(env, release["id"], state, out)

    # Publish it, moving GitHub's latest release forward only.
    if ready.get("draft"):
        latest = github.api(env.github, "GET", "/releases/latest", accept_404=True)
        github.api(env.github, "PATCH", f"/releases/{release['id']}", {
            "draft": False,
            "make_latest": make_latest(state["version"], prerelease,
                                       latest.get("tag_name") if isinstance(latest, dict) else None),
            "prerelease": prerelease,
        })

    # Read it back as anyone would, until GitHub reports it published and immutable.
    verdict: list[str] = []
    seen: dict | None = None
    for attempt in range(1, settle.attempts + 1):
        try:
            found = github.api(env.github.anonymous(), "GET", f"/releases/tags/{state['tag']}", accept_404=True)
            seen = found if isinstance(found, dict) else None
        except github.ServerError:
            seen = None
        verdict = published_problems(env, seen, state, prerelease)
        if not verdict or attempt == settle.attempts:
            break
        time.sleep(settle.interval)
    if verdict:
        raise Refused(verdict)
    return {
        "status": "released",
        "version": state["version"],
        "tag": state["tag"],
        "commit": state["commit"],
        "branch": state["branch"],
        "prerelease": prerelease,
        "assets": [asset["name"] for asset in release_files(state)],
        "releaseManifestSha256": state["releaseManifest"]["sha256"],
        "releaseUrl": f"{env.server}/{env.repository}/releases/tag/{state['tag']}",
    }


# ---------------------------------------------------------------------------------------------------
# The command line
# ---------------------------------------------------------------------------------------------------


def write_outputs(values: dict[str, str]) -> None:
    target = os.environ.get("GITHUB_OUTPUT")
    if target:
        with open(target, "a", encoding="utf-8") as handle:
            for key, value in values.items():
                handle.write(f"{key}={value}\n")


COMMANDS = {"actors", "plan", "commit", "check", "seal", "record", "verify", "finalize"}


def main(argv: list[str]) -> int:
    try:
        if not argv or argv[0] not in COMMANDS:
            raise Refused(["usage: release.py <actors|plan|commit|check|seal ASSETS|record|verify|finalize> (inputs come from the environment)"])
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
        else:
            report = finalize(env, out, Actors.from_process(), Settle.from_process(12, 5000), sealed)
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
