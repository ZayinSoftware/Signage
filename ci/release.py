#!/usr/bin/env python3
"""One Signage release, as a handful of idempotent phases the `Release Signage` workflow runs in order.

Modelled on Ekklesia's `scripts/release.ts` (platform ADR 0070), for Signage's own repository, version,
and artifacts. Every phase decides what to do from what already exists, never from what a previous run
intended, so a failed or interrupted release is finished by running it again with the same version.

  plan      Read-only. Authorizes the caller, validates the version, reads every tag, release, branch,
            and CI status it depends on, and decides `fresh` or `resume`.
  commit    Builds (or, on resume, re-verifies) the release commit: main's tip with only the version
            edit applied (`ci/release_version.py`). Nothing is pushed. Writes a bundle holding it.
  check     Run in a checkout of the release commit: every versioned file states the version.
  seal      Checks the release bundle the gate built from that commit (six files, the package naming
            the version and that commit, its manifest exactly the commit's), and writes the state.
  record    Privileged. Re-verifies the commit, pushes it as `release/v<version>`, and prepares a DRAFT
            Gitea release holding every asset. Everything here is reversible.
  finalize  Privileged. Tags the verified commit, publishes the release, and verifies the branch, the
            tag, the release, and every asset (read back anonymously). Success only when all hold.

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
import urllib.error
import urllib.parse
import urllib.request
import uuid
from dataclasses import dataclass
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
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
STATE_FORMAT = 1
RELEASE_AUTHOR = {
    "GIT_AUTHOR_NAME": "Signage release workflow",
    "GIT_AUTHOR_EMAIL": "release@signage.invalid",
    "GIT_COMMITTER_NAME": "Signage release workflow",
    "GIT_COMMITTER_EMAIL": "release@signage.invalid",
}


class Refused(Exception):
    """The release is refused, with every reason. Before `record`, nothing has been changed."""

    def __init__(self, problems: list[str]) -> None:
        super().__init__("The release is refused:\n" + "\n".join(f"  - {problem}" for problem in problems))
        self.problems = problems


@dataclass(frozen=True)
class Environment:
    server: str
    repository: str
    token: str | None
    workdir: Path
    # Where Git talks to instead of `<server>/<repository>.git`: the offline tests' bare repository.
    remote: str

    @staticmethod
    def from_process() -> "Environment":
        server = os.environ.get("GITHUB_SERVER_URL", "").strip().rstrip("/")
        repository = os.environ.get("GITHUB_REPOSITORY", "").strip()
        if not server or not repository:
            raise Refused(["GITHUB_SERVER_URL and GITHUB_REPOSITORY must be set."])
        token = os.environ.get("RELEASE_TOKEN", "").strip() or None
        remote = os.environ.get("RELEASE_GIT_REMOTE", "").strip() or f"{server}/{repository}.git"
        return Environment(server, repository, token, Path.cwd(), remote)


# ---------------------------------------------------------------------------------------------------
# Git and the API
# ---------------------------------------------------------------------------------------------------


def git(env: Environment, *args: str, authenticated: bool = False, extra: dict[str, str] | None = None,
        cwd: Path | None = None, stdin: str | None = None) -> str:
    environment = {**os.environ, "GIT_TERMINAL_PROMPT": "0", **(extra or {})}
    header = None
    if authenticated and env.token:
        # actions/checkout's own scheme: HTTP basic with the token as the password.
        header = base64.b64encode(f"x-access-token:{env.token}".encode()).decode()
        environment.update({
            "GIT_CONFIG_COUNT": "1",
            "GIT_CONFIG_KEY_0": f"http.{env.server}/.extraheader",
            "GIT_CONFIG_VALUE_0": f"Authorization: Basic {header}",
        })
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


def request(env: Environment, method: str, url: str, *, body: bytes | None = None,
            headers: dict[str, str] | None = None, anonymous: bool = False,
            accept_404: bool = False) -> bytes | None:
    request_headers = {"Accept": "application/json", "User-Agent": "signage-release", **(headers or {})}
    if env.token and not anonymous:
        request_headers["Authorization"] = f"token {env.token}"
    try:
        with urllib.request.urlopen(urllib.request.Request(url, data=body, method=method,
                                                           headers=request_headers), timeout=120) as response:
            return response.read()
    except urllib.error.HTTPError as error:
        if accept_404 and error.code == 404:
            return None
        raise RuntimeError(f"{method} {urllib.parse.urlsplit(url).path} answered HTTP {error.code}.") from None
    except urllib.error.URLError:
        raise RuntimeError(f"{method} {urllib.parse.urlsplit(url).path} could not reach the server.") from None


def api(env: Environment, method: str, route: str, payload: object | None = None, *,
        accept_404: bool = False) -> object | None:
    body = json.dumps(payload).encode() if payload is not None else None
    data = request(env, method, f"{env.server}/api/v1/repos/{env.repository}{route}", body=body,
                   headers={"Content-Type": "application/json"} if body is not None else None,
                   accept_404=accept_404)
    return json.loads(data) if data else None


def find_release(env: Environment, tag: str) -> dict | None:
    """The release for `tag`, published or draft (drafts are listed only to a writer)."""
    for page in range(1, 6):
        listed = api(env, "GET", f"/releases?limit=50&page={page}") or []
        for release in listed:  # type: ignore[union-attr]
            if isinstance(release, dict) and release.get("tag_name") == tag:
                return release
        if len(listed) < 50:  # type: ignore[arg-type]
            return None
    return None


def published_releases(env: Environment) -> list[dict]:
    """Every published (not draft) release, newest first."""
    releases: list[dict] = []
    for page in range(1, 21):
        listed = api(env, "GET", f"/releases?limit=50&page={page}") or []
        releases.extend(entry for entry in listed if isinstance(entry, dict) and not entry.get("draft"))  # type: ignore[union-attr]
        if len(listed) < 50:  # type: ignore[arg-type]
            break
    return releases


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: Path) -> str:
    return release_assets.sha256(path)


def ci_verdict(env: Environment, sha: str) -> tuple[str | None, list[str]]:
    """Has CI passed on `sha`? Its own push run says so, or, for a merge whose files are exactly the
    merged pull request's, that pull request's run (platform ADR 0071). A failed run is never
    overridden."""
    branch = api(env, "GET", "/branches/main") or {}
    pull = list(branch.get("status_check_contexts") or [])  # type: ignore[union-attr]
    if not pull:
        return None, ["main has no required status checks to read, so the release cannot tell whether CI passed."]
    push = [context.replace("(pull_request)", "(push)") for context in pull]

    def statuses(commit: str) -> dict[str, str]:
        data = api(env, "GET", f"/commits/{commit}/status") or {}
        return {entry["context"]: entry["status"] for entry in data.get("statuses") or []}  # type: ignore[union-attr]

    own = statuses(sha)
    missing = [context for context in push if own.get(context) != "success"]
    problems = [f'CI has not passed on {sha[:8]}: "{context}" is {own.get(context, "missing")}.' for context in missing]
    if not missing:
        return f"the push run on {sha[:8]}", []
    if any(own.get(context) in ("failure", "error") for context in push):
        return None, problems
    tree = git(env, "rev-parse", f"{sha}^{{tree}}")
    parents = git(env, "rev-list", "--parents", "-n", "1", sha).split()[1:]
    for candidate in [sha, *parents[1:]]:
        try:
            if git(env, "rev-parse", f"{candidate}^{{tree}}") != tree:
                continue
        except RuntimeError:
            continue
        theirs = statuses(candidate)
        if all(theirs.get(context) == "success" for context in pull):
            return f"the pull request's own run on {candidate[:8]}, whose files are exactly {sha[:8]}'s", []
    return None, problems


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
             release: dict | None) -> tuple[str, list[str]]:
    """A version is only ever `fresh` (nothing of it exists) or a `resume` of a release this automation
    began (its `release/v<version>` branch exists, and everything else agrees with it). Anything else is
    a version someone else used: refused, never overwritten."""
    if branch_commit is None:
        problems = []
        if tag_commit is not None:
            problems.append(
                f"Tag v{version} already exists and no release/v{version} branch records it, so this workflow "
                "did not make it. A tag is never moved or reused: see docs/releasing.md, "
                "\"A tag or release made by hand\"."
            )
        if release is not None and not release.get("draft"):
            problems.append(
                f"A published release for v{version} already exists with no release/v{version} branch. "
                "See docs/releasing.md, \"A tag or release made by hand\"."
            )
        return "fresh", problems
    if tag_commit is not None and tag_commit != branch_commit:
        return "resume", [f"Tag v{version} is at {tag_commit[:8]} but release/v{version} is at {branch_commit[:8]}. Neither is ever moved."]
    if tag_commit is not None and release is not None and not release.get("draft"):
        return "resume", [f"Version {version} is already released: tag v{version} and its published release exist."]
    if release is not None and not release.get("draft"):
        return "resume", [f"A release for v{version} was published by hand before its tag existed. See docs/releasing.md, \"A tag or release made by hand\"."]
    return "resume", []


def generated_notes(env: Environment, title: str, since: str | None, base: str) -> str:
    log = git(env, "log", "--first-parent", "--format=%s", *([f"{since}..{base}"] if since else [base]))
    items = []
    for subject in log.splitlines():
        if not subject or subject.startswith("chore(release)") or subject.startswith("chore: release"):
            continue
        merge = re.match(r"^Merge pull request '(.+)' \((#\d+)\) from ", subject)
        items.append(f"- {merge.group(1)} ({merge.group(2)})" if merge else f"- {subject}")
    return "\n".join([
        f"# {title}", "", "## Changes", "",
        *(items or ["- No merged changes were found since the previous release."]),
        "", "_These notes were generated from merged pull requests. Edit this release in Gitea to refine them._", "",
    ])


def plan(env: Environment) -> dict:
    version = os.environ.get("RELEASE_VERSION", "").strip()
    actor = os.environ.get("RELEASE_ACTOR", "")
    ref = os.environ.get("GITHUB_REF", "")
    dry_run = os.environ.get("RELEASE_DRY_RUN", "").strip().lower() in ("true", "1", "yes")
    prerelease = os.environ.get("RELEASE_PRERELEASE", "true").strip().lower() not in ("false", "0", "no")
    sha = os.environ.get("GITHUB_SHA") or git(env, "rev-parse", "HEAD")
    tag, branch = f"v{version}", f"release/v{version}"
    problems: list[str] = []
    warnings: list[str] = []

    # 1. Who, and from where. Only a listed maintainer; only main (a dry run may be rehearsed anywhere).
    listed = maintainers((env.workdir / MAINTAINERS_FILE).read_text(encoding="utf-8")
                         if (env.workdir / MAINTAINERS_FILE).is_file() else "")
    if actor not in listed:
        problems.append(f'"{actor}" is not listed in {MAINTAINERS_FILE}. Only a listed maintainer may run a release.')
    if ref != "refs/heads/main" and not dry_run:
        problems.append(f"A release runs only on main, not {ref}. A dry run may be rehearsed anywhere.")
    if versions.parse(version) is None:
        raise Refused(problems + [f'"{version}" is not a release version. Use MAJOR.MINOR.PATCH, such as 0.3.0: no "v", no suffix.'])

    # 2. Facts, read once.
    refs = remote_refs(env, "refs/tags/v*", f"refs/heads/{branch}", "refs/heads/main")
    tags = [name.removeprefix("refs/tags/v") for name in refs if name.startswith("refs/tags/v")]
    tag_commit = refs.get(f"refs/tags/{tag}")
    branch_commit = refs.get(f"refs/heads/{branch}")
    main_tip = refs.get("refs/heads/main")
    try:
        release = find_release(env, tag)
    except RuntimeError:
        release = None
        warnings.append("Releases could not be read with this credential; notes may not come from a draft.")
    mode, state_problems = classify(version, tag_commit, branch_commit, release)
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
    try:
        known.extend(value for value in (entry.get("tag_name", "").removeprefix("v")
                                         for entry in published_releases(env)) if value != version)
    except RuntimeError:
        warnings.append("Published releases could not be read; the next version is decided from the tags alone.")
    if release is not None and mode == "fresh" and not release.get("draft"):
        known.append(release.get("tag_name", "").removeprefix("v"))
    try:
        main_version = json.loads(git_show(env, base, versions.PACKAGE_JSON)).get("version")
    except (KeyError, json.JSONDecodeError):
        main_version = None
    if main_version != versions.DEVELOPMENT_VERSION:
        problems.append(f"main states {main_version!r} in {versions.PACKAGE_JSON}, not {versions.DEVELOPMENT_VERSION}. "
                        "Released versions are never written to main (ADR 0010); only the release commit states one.")
    problems.extend(versions.requested_version_problems(version, known))

    # 5. Has CI passed on what is released?
    try:
        evidence, ci_problems = ci_verdict(env, base)
    except RuntimeError as error:
        evidence, ci_problems = None, [f"CI status could not be read: {error}"]
    if ref == "refs/heads/main" or mode == "resume":
        problems.extend(ci_problems)
    else:
        warnings.extend(f"(dry run on {ref}) {problem}" for problem in ci_problems)

    if problems:
        raise Refused(problems)

    # 6. Notes: the inputs, then a draft prepared in Gitea for the tag, then generated.
    title = os.environ.get("RELEASE_TITLE", "").strip() or (release or {}).get("name", "").strip() or f"Signage {tag}"
    body = os.environ.get("RELEASE_NOTES", "").replace("\\n", "\n").strip()
    source = "inputs"
    if not body and release is not None and release.get("draft") and (release.get("body") or "").strip():
        body, source = release["body"].strip(), "draft"
    if not body:
        published = sorted((value for value in known if value in tags and versions.parse(value)),
                           key=versions.parse)  # type: ignore[arg-type]
        since = f"refs/tags/v{published[-1]}" if published else None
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
        "actor": actor,
        "runId": os.environ.get("GITHUB_RUN_ID", "local"),
        "base": base,
        "existingCommit": existing,
        "ciEvidence": evidence,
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
        # (a new commit would differ in its timestamp), and the publish job fetches it from its branch.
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
    # A commit made here exists only in this job's checkout: the publish job receives it as a bundle.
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
    }
    (out / STATE_FILE).write_text(json.dumps(state, indent=2) + "\n", encoding="utf-8")
    return state


def read_state(out: Path) -> dict:
    state = json.loads((out / STATE_FILE).read_text(encoding="utf-8"))
    if state.get("stateFormat") != STATE_FORMAT:
        raise Refused([f"{STATE_FILE} is not a release state this tool reads."])
    problems = []
    for asset in state["assets"]:
        path = out / ASSETS_DIRECTORY / asset["name"]
        if not path.is_file() or sha256_file(path) != asset["sha256"]:
            problems.append(f"{asset['name']} in the artifact is not the file the gate sealed.")
    if problems:
        raise Refused(problems)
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


def upload(env: Environment, release_id: int, path: Path) -> None:
    boundary = uuid.uuid4().hex
    body = (
        f"--{boundary}\r\n"
        f'Content-Disposition: form-data; name="attachment"; filename="{path.name}"\r\n'
        "Content-Type: application/octet-stream\r\n\r\n"
    ).encode() + path.read_bytes() + f"\r\n--{boundary}--\r\n".encode()
    request(env, "POST",
            f"{env.server}/api/v1/repos/{env.repository}/releases/{release_id}/assets?name={urllib.parse.quote(path.name)}",
            body=body, headers={"Content-Type": f"multipart/form-data; boundary={boundary}"})


def ensure_assets(env: Environment, release_id: int, state: dict, out: Path) -> None:
    """Every sealed asset is on the release with exactly its bytes; missing ones are uploaded, nothing is
    ever replaced or deleted, and anything else on the release is a stop."""
    release = api(env, "GET", f"/releases/{release_id}") or {}
    present = {asset["name"]: asset for asset in release.get("assets") or []}  # type: ignore[union-attr]
    wanted = {asset["name"] for asset in state["assets"]}
    extra = sorted(set(present) - wanted)
    if extra:
        raise Refused([f"The release holds files this release did not build: {extra}. Remove them from the draft in Gitea, then run again."])
    for asset in state["assets"]:
        if asset["name"] not in present:
            upload(env, release_id, out / ASSETS_DIRECTORY / asset["name"])
    after = api(env, "GET", f"/releases/{release_id}") or {}
    attached = {asset["name"]: asset for asset in after.get("assets") or []}  # type: ignore[union-attr]
    problems = []
    for asset in state["assets"]:
        found = attached.get(asset["name"])
        if found is None:
            problems.append(f"{asset['name']} is not attached to the release.")
            continue
        remote = sha256_bytes(request(env, "GET", found["browser_download_url"]) or b"")
        if remote != asset["sha256"]:
            problems.append(f"{asset['name']} on the release has other bytes than the artifact ({remote[:12]} vs {asset['sha256'][:12]}). It is not replaced: delete it from the draft in Gitea, then run again.")
    if problems:
        raise Refused(problems)


def verified_against_main(env: Environment, state: dict, out: Path) -> dict[str, str]:
    refs = remote_refs(env, "refs/heads/main", f"refs/heads/{state['branch']}", f"refs/tags/{state['tag']}")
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


def record(env: Environment, out: Path) -> dict:
    if not env.token:
        raise Refused(["Recording a release needs a credential."])
    state = read_state(out)
    refs = verified_against_main(env, state, out)
    on_server = refs.get(f"refs/heads/{state['branch']}")
    pushed = False
    if on_server is None:
        git(env, "push", "--quiet", env.remote, f"{state['commit']}:refs/heads/{state['branch']}", authenticated=True)
        pushed = True
        after = remote_refs(env, f"refs/heads/{state['branch']}").get(f"refs/heads/{state['branch']}")
        if after != state["commit"]:
            raise Refused([f"{state['branch']} is {after or 'absent'} after the push, not the release commit."])
    elif on_server != state["commit"]:
        raise Refused([f"{state['branch']} is at {on_server[:8]}, not the release commit {state['commit'][:8]}. It is not moved."])

    release = find_release(env, state["tag"])
    if release is not None and not release.get("draft"):
        raise Refused([f"Release {state['tag']} is already published, so it is not this run's draft. See docs/releasing.md, \"A tag or release made by hand\"."])
    fields = {"name": state["notes"]["title"], "body": state["notes"]["body"],
              "prerelease": state["prerelease"], "target_commitish": state["commit"]}
    if release is None:
        release = api(env, "POST", "/releases", {**fields, "tag_name": state["tag"], "draft": True})
    elif release.get("draft"):
        release = api(env, "PATCH", f"/releases/{release['id']}", fields)
    if not isinstance(release, dict) or not isinstance(release.get("id"), int):
        raise Refused(["The draft release could not be prepared."])
    ensure_assets(env, release["id"], state, out)
    return {"pushed": pushed, "draftId": release["id"]}


def finalize(env: Environment, out: Path) -> dict:
    if not env.token:
        raise Refused(["Finalizing a release needs a credential."])
    state = read_state(out)
    refs = verified_against_main(env, state, out)
    if refs.get(f"refs/heads/{state['branch']}") != state["commit"]:
        raise Refused([f"{state['branch']} is not the release commit: run the release again, so `record` makes it."])
    release = find_release(env, state["tag"])
    if release is None:
        raise Refused([f"There is no release prepared for {state['tag']}: run the release again, so `record` prepares it."])
    ensure_assets(env, release["id"], state, out)

    existing = refs.get(f"refs/tags/{state['tag']}")
    if existing is not None and existing != state["commit"]:
        raise Refused([f"Tag {state['tag']} is at {existing[:8]}, not the release commit {state['commit'][:8]}. It is never moved."])
    if existing is None:
        git(env, "push", "--quiet", env.remote, f"{state['commit']}:refs/tags/{state['tag']}", authenticated=True)
    if release.get("draft"):
        api(env, "PATCH", f"/releases/{release['id']}", {"draft": False})

    verdict = []
    final = find_release(env, state["tag"])
    if final is None or final.get("draft"):
        verdict.append(f"Release {state['tag']} is not published.")
    elif bool(final.get("prerelease")) != bool(state["prerelease"]):
        verdict.append(f"Release {state['tag']}'s pre-release flag is not {state['prerelease']}.")
    after = remote_refs(env, f"refs/tags/{state['tag']}", f"refs/heads/{state['branch']}")
    if after.get(f"refs/tags/{state['tag']}") != state["commit"]:
        verdict.append(f"Tag {state['tag']} does not point at the release commit.")
    if after.get(f"refs/heads/{state['branch']}") != state["commit"]:
        verdict.append(f"{state['branch']} does not point at the release commit.")
    attached = {asset["name"]: asset for asset in (final or {}).get("assets") or []}
    for asset in state["assets"]:
        found = attached.get(asset["name"])
        if found is None:
            verdict.append(f"{asset['name']} is missing from the published release.")
            continue
        # Read back as anyone would: anonymously.
        public = sha256_bytes(request(env, "GET", found["browser_download_url"], anonymous=True) or b"")
        if public != asset["sha256"]:
            verdict.append(f"{asset['name']} as published has other bytes than the artifact.")
    if verdict:
        raise Refused(verdict)
    return {
        "status": "released",
        "version": state["version"],
        "tag": state["tag"],
        "commit": state["commit"],
        "branch": state["branch"],
        "assets": [asset["name"] for asset in state["assets"]],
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


def main(argv: list[str]) -> int:
    try:
        if not argv or argv[0] not in {"plan", "commit", "check", "seal", "record", "finalize"}:
            raise Refused(["usage: release.py <plan|commit|check|seal ASSETS|record|finalize> (inputs come from the environment)"])
        env = Environment.from_process()
        out = env.workdir / os.environ.get("RELEASE_PREPARED", OUTPUT_DIRECTORY)
        command = argv[0]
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
            print(f"Sealed {state['tag']}: {len(state['assets'])} assets from {state['commit'][:12]}.")
        elif command == "record":
            result = record(env, out)
            print(f"Recorded: {'pushed' if result['pushed'] else 'found'} the release branch; draft release #{result['draftId']} holds every verified asset.")
        else:
            report = finalize(env, out)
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
