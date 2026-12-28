#!/usr/bin/env python3
"""A fake GitHub for the release tests (`ci/test_release.py`): never a real server, credential or tag.

It serves, each on its own loopback origin, as GitHub does:

  api        the REST API the release uses: releases, assets, a branch's rules, check runs, workflow
             runs, a commit's pull requests and tree, rulesets, and the attestation store.
  uploads    release asset uploads.
  web        Git over smart HTTP (`git http-backend`) and release downloads, which redirect.
  downloads  where downloads end, as GitHub's storage, which refuses a credential.

Tokens name who calls: the release App, a read-only job token, someone with Write, or a repository
administrator. Drafts are listed only to a credential that can write. The repository's rulesets are
enforced on every push by a `pre-receive` hook, with the release App as their only bypass actor where a
ruleset names it, and are read back through the API as the release's pre-flight reads them; as on
GitHub, only an administrator is shown who may bypass a ruleset, and every change to a ruleset moves
the time GitHub says it was last updated, which it writes in the reader's time zone. A push with a file
over 100 MiB is refused. An edit of a draft
that does not name its tag unbinds the tag. Publishing makes a release immutable when the repository
has immutable releases.
"""

from __future__ import annotations

import datetime
import hashlib
import http.server
import json
import os
import socketserver
import subprocess
import sys
import threading
import urllib.parse
from pathlib import Path
from typing import Callable

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from release_github import ref_pattern_matches  # noqa: E402
GITHUB_ACTIONS = 15368
APP_ID = 424242
APP_TOKEN = "test-app-token-not-a-secret"
READ_TOKEN = "test-read-token-not-a-secret"
WRITE_TOKEN = "test-write-token-not-a-secret"
ADMIN_TOKEN = "test-admin-token-not-a-secret"
IDENTITIES = {APP_TOKEN: "app", READ_TOKEN: "reader", WRITE_TOKEN: "writer", ADMIN_TOKEN: "admin"}
WRITERS = frozenset({"app", "writer"})
# GitHub writes a ruleset's times in the time zone it knows for the person who reads them, and in UTC for
# an app, so the administrator who verifies a ruleset and the release App read one moment differently.
ADMIN_ZONE = datetime.timezone(datetime.timedelta(hours=-6))
ZERO = "0" * 40
# GitHub refuses a push that brings a file larger than this.
PUSH_FILE_LIMIT = 100 * 1024 * 1024

HOOK = '''#!{python}
"""Enforces the fake GitHub's file size limit and rulesets on a push, as GitHub does: a refused update
refuses the push."""
import json, os, subprocess, sys
sys.path.insert(0, {ci!r})
from release_github import ref_pattern_matches

ZERO = "0" * 40
if not os.environ.get("FAKE_GITHUB_RULES"):
    sys.exit(0)  # a push from the test's own file path stands in for a merge through main's queue
with open(os.environ["FAKE_GITHUB_RULES"], encoding="utf-8") as handle:
    rules = json.load(handle)
identity = os.environ.get("REMOTE_USER", "")
refused = []
updates = [line.split() for line in sys.stdin.read().splitlines()]
brought = [new for _, new, _ in updates if new != ZERO]
if brought:
    listed = subprocess.run(["git", "rev-list", "--objects", *brought, "--not", "--all"], capture_output=True, text=True, check=True).stdout
    sizes = subprocess.run(["git", "cat-file", "--batch-check=%(objecttype) %(objectsize) %(rest)"], input=listed,
                           capture_output=True, text=True, check=True).stdout
    for entry in sizes.splitlines():
        kind, size, name = entry.split(" ", 2)
        if kind == "blob" and int(size) > rules["pushFileLimit"]:
            refused.append(f"File {{name}} is {{int(size) / 2**20:.2f}} MB; this exceeds GitHub's file size limit of "
                           f"{{rules['pushFileLimit'] / 2**20:.2f}} MB")
if refused:
    for reason in refused:
        print(f"error: {{reason}}", file=sys.stderr)
    print("error: GH001: Large files detected. You may want to try Git Large File Storage - https://git-lfs.github.com.", file=sys.stderr)
    sys.exit(1)
for old, new, ref in updates:
    action = "creation" if old == ZERO else "deletion" if new == ZERO else "update"
    for ruleset in rules["rulesets"]:
        if ruleset.get("enforcement") != "active":
            continue
        kind = "refs/tags/" if ruleset.get("target") == "tag" else "refs/heads/"
        names = ruleset["conditions"]["ref_name"]
        if not ref.startswith(kind) or not any(ref_pattern_matches(p, ref) for p in names["include"]) \\
                or any(ref_pattern_matches(p, ref) for p in names.get("exclude", [])):
            continue
        if identity == "app" and any(actor.get("actor_type") == "Integration" and actor.get("actor_id") == rules["appId"]
                                     for actor in ruleset.get("bypass_actors", [])):
            continue
        for rule in ruleset["rules"]:
            if rule["type"] == action or (rule["type"] == "non_fast_forward" and action == "update" and subprocess.run(
                    ["git", "merge-base", "--is-ancestor", old, new]).returncode != 0):
                refused.append(f"{{ref}}: {{rule['type']}} is restricted by ruleset \\"{{ruleset['name']}}\\"")
if refused:
    print("error: GH013: Repository rule violations found.", file=sys.stderr)
    for reason in refused:
        print(f"- {{reason}}", file=sys.stderr)
    sys.exit(1)
'''


def ruleset_time(stamp: str, identity: str | None) -> str:
    """A ruleset's time as GitHub writes it for this reader."""
    if identity != "admin":
        return stamp
    return datetime.datetime.fromisoformat(stamp).astimezone(ADMIN_ZONE).isoformat(timespec="milliseconds")


def default_rulesets() -> list[dict]:
    """Signage's rules (ADR 0016): main changes only through pull requests; release branches and
    tags are created only by the release App and never move or go."""
    app = [{"actor_id": APP_ID, "actor_type": "Integration", "bypass_mode": "always"}]

    def ruleset(identifier: int, name: str, target: str, include: str, rules: list[str], bypass: list) -> dict:
        return {"id": identifier, "name": name, "target": target, "enforcement": "active",
                "source_type": "Repository", "conditions": {"ref_name": {"include": [include], "exclude": []}},
                "rules": [{"type": rule} for rule in rules], "bypass_actors": bypass,
                "created_at": "2026-01-01T00:00:00.000Z", "updated_at": "2026-01-01T00:00:00.000Z"}

    return [
        ruleset(1, "main", "branch", "~DEFAULT_BRANCH", ["deletion", "non_fast_forward", "update"], []),
        ruleset(2, "Release branches: created by the release App", "branch", "refs/heads/release/v*", ["creation"], app),
        ruleset(3, "Release branches never move", "branch", "refs/heads/release/v*", ["update", "deletion", "non_fast_forward"], []),
        ruleset(4, "Release tags: created by the release App", "tag", "refs/tags/v*", ["creation"], app),
        ruleset(5, "Release tags never move", "tag", "refs/tags/v*", ["update", "deletion"], []),
        # The copy of each authorization beyond Write's reach (ADR 0016 decision 5).
        ruleset(6, "Release authorizations: created by the release App", "branch",
                "refs/heads/release-authorization/v*", ["creation"], app),
        ruleset(7, "Release authorizations never change", "branch", "refs/heads/release-authorization/v*",
                ["update", "deletion", "non_fast_forward"], []),
    ]


class Server:
    def __init__(self, name: str, fake: "FakeGitHub") -> None:
        handler = _handler(name, fake)
        self.server = socketserver.ThreadingTCPServer(("127.0.0.1", 0), handler)
        self.server.daemon_threads = True
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        host, port = self.server.server_address[:2]
        self.origin = f"http://{host}:{port}"

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()


class FakeGitHub:
    def __init__(self, directory: Path, repository: str = "ZayinSoftware/Signage",
                 contexts: tuple[str, ...] = ()) -> None:
        self.repository = repository
        self.root = directory / "github"
        self.bare = self.root / f"{repository}.git"
        self.bare.parent.mkdir(parents=True)
        subprocess.run(["git", "init", "--quiet", "--bare", "--initial-branch=main", str(self.bare)], check=True)
        hook = self.bare / "hooks" / "pre-receive"
        hook.write_text(HOOK.format(python=sys.executable, ci=str(HERE)), encoding="utf-8")
        hook.chmod(0o755)
        self.rules_file = self.root / "rules.json"
        self.lock = threading.RLock()
        self.releases: dict[int, dict] = {}
        self.assets: dict[int, dict] = {}
        self.latest: int | None = None
        self.next_id = 100
        self.required = [{"context": context, "integration_id": GITHUB_ACTIONS} for context in contexts]
        self.check_runs: list[dict] = []
        self.workflow_runs: dict[int, dict] = {}
        self.pulls: dict[str, list[dict]] = {}
        self.rulesets = default_rulesets()
        self.push_file_limit = PUSH_FILE_LIMIT
        # GitHub's attestation store: every bundle stored, by the SHA-256 of each of its subjects.
        self.attestations: dict[str, list[dict]] = {}
        self.immutable_releases = True
        # Signage is public: anyone may read the repository and its attestations.
        self.public = True
        # Assets GitHub lists with a null digest, as it did before it recorded one for each.
        self.undigested: set[str] = set()
        self.page_size = 100
        # (server, method, path, Authorization header) for every request; writes and pushes by whom.
        self.requests: list[tuple[str, str, str, str | None]] = []
        self.writes: list[tuple[str, str, str]] = []
        # A test's own answer for a request, before the fake's: (server, method, path) -> response.
        self.intercept: Callable[[str, str, str], tuple[int, dict[str, str], bytes] | None] | None = None
        self.servers = {name: Server(name, self) for name in ("api", "uploads", "web", "downloads")}

    def close(self) -> None:
        for server in self.servers.values():
            server.close()

    def origin(self, name: str) -> str:
        return self.servers[name].origin

    # ---- state the tests arrange -----------------------------------------------------------------

    def new_id(self) -> int:
        with self.lock:
            self.next_id += 1
            return self.next_id

    def add_release(self, tag_name: str, *, draft: bool = True, prerelease: bool = True, name: str = "",
                    body: str = "", target_commitish: str = "main", immutable: bool = False) -> dict:
        release = {"id": self.new_id(), "tag_name": tag_name, "name": name, "body": body, "draft": draft,
                   "prerelease": prerelease, "target_commitish": target_commitish,
                   "immutable": immutable and not draft, "assets": []}
        with self.lock:
            self.releases[release["id"]] = release
        return release

    def put_asset(self, release: dict, name: str, data: bytes) -> dict:
        asset = {"id": self.new_id(), "name": name, "data": data, "release": release["id"]}
        with self.lock:
            self.assets[asset["id"]] = asset
            release["assets"].append(asset["id"])
        return asset

    def drop_asset(self, release: dict, name: str) -> None:
        with self.lock:
            for identifier in list(release["assets"]):
                if self.assets[identifier]["name"] == name:
                    release["assets"].remove(identifier)
                    del self.assets[identifier]

    def release_for(self, tag: str) -> dict:
        return next(release for release in self.releases.values() if release["tag_name"] == tag)

    def asset_names(self, release: dict) -> list[str]:
        return [self.assets[identifier]["name"] for identifier in release["assets"]]

    def passed(self, sha: str, conclusion: str = "success", *, event: str = "push", branch: str | None = "main",
               app: int = GITHUB_ACTIONS, path: str = ".github/workflows/ci.yml",
               names: list[str] | None = None, status: str = "completed") -> None:
        """A CI run on `sha`: one workflow run, its check suite, and a check run per required check."""
        suite = self.new_id()
        run = {"id": self.new_id(), "path": path, "event": event, "head_sha": sha, "head_branch": branch,
               "check_suite_id": suite}
        with self.lock:
            self.workflow_runs[suite] = run
            for name in names if names is not None else [check["context"] for check in self.required]:
                self.check_runs.append({"id": self.new_id(), "name": name, "head_sha": sha, "status": status,
                                        "conclusion": conclusion if status == "completed" else None,
                                        "app": {"id": app}, "check_suite": {"id": suite}})

    def change_ruleset(self, identifier: int, **fields: object) -> dict:
        """A change an administrator makes to a ruleset: GitHub then says it was updated later."""
        with self.lock:
            ruleset = next(ruleset for ruleset in self.rulesets if ruleset["id"] == identifier)
            ruleset.update(fields)
            later = self.new_id()  # increases: each change is later than the one before
            ruleset["updated_at"] = f"2026-02-01T{later // 3600 % 24:02d}:{later // 60 % 60:02d}:{later % 60:02d}.000Z"
            return ruleset

    def attest(self, bundle: dict, digests: list[str]) -> None:
        """What `actions/attest` does: stores the bundle under the SHA-256 of each of its subjects."""
        with self.lock:
            for digest in dict.fromkeys(digests):
                self.attestations.setdefault(digest, []).append({"bundle": bundle, "repository_id": 1})

    def branch_rules(self, branch: str) -> list[dict]:
        """The rules that apply to a branch, each naming its ruleset, as GitHub lists them."""
        ref = f"refs/heads/{branch}"
        rules = []
        for ruleset in self.rulesets:
            names = ruleset["conditions"]["ref_name"]
            if ruleset.get("enforcement") != "active" or ruleset.get("target") != "branch" \
                    or not any(ref_pattern_matches(p, ref) for p in names["include"]) \
                    or any(ref_pattern_matches(p, ref) for p in names.get("exclude", [])):
                continue
            rules.extend({"type": rule["type"], "ruleset_id": ruleset["id"], "ruleset_source_type": "Repository",
                          "ruleset_source": self.repository} for rule in ruleset["rules"])
        return rules

    # ---- views --------------------------------------------------------------------------------------

    def asset_view(self, asset: dict) -> dict:
        release = self.releases[asset["release"]]
        return {"id": asset["id"], "name": asset["name"], "size": len(asset["data"]), "state": "uploaded",
                "digest": None if asset["name"] in self.undigested else f"sha256:{hashlib.sha256(asset['data']).hexdigest()}",
                "url": f"{self.origin('api')}/repos/{self.repository}/releases/assets/{asset['id']}",
                "browser_download_url": f"{self.origin('web')}/{self.repository}/releases/download/"
                                        f"{urllib.parse.quote(release['tag_name'])}/{urllib.parse.quote(asset['name'])}"}

    def release_view(self, release: dict) -> dict:
        return {**{key: value for key, value in release.items() if key != "assets"},
                "html_url": f"{self.origin('web')}/{self.repository}/releases/tag/{release['tag_name']}",
                "assets": [self.asset_view(self.assets[identifier]) for identifier in release["assets"]]}

    def git(self, *args: str) -> subprocess.CompletedProcess:
        return subprocess.run(["git", *args], cwd=self.bare, capture_output=True, text=True)

    def ref(self, ref: str) -> str | None:
        result = self.git("rev-parse", "--verify", "--quiet", f"{ref}^{{commit}}")
        return result.stdout.strip() if result.returncode == 0 else None

    # ---- the API ------------------------------------------------------------------------------------

    def api(self, method: str, route: str, query: dict, body: bytes, identity: str | None,
            accept: str) -> tuple[int, dict[str, str], object]:
        writer = identity in WRITERS
        visible = lambda release: writer or not release["draft"]  # noqa: E731
        parts = route.strip("/").split("/")
        if method == "GET":
            if route in ("", "/"):
                if not self.public and identity is None:
                    return 404, {}, {"message": "Not Found"}
                return 200, {}, {"full_name": self.repository, "private": not self.public,
                                 "visibility": "public" if self.public else "private"}
            if route == "/releases":
                listed = sorted((r for r in self.releases.values() if visible(r)), key=lambda r: -r["id"])
                return self.paged(route, query, [self.release_view(r) for r in listed])
            if route == "/releases/latest":
                release = self.releases.get(self.latest or 0)
                return (200, {}, self.release_view(release)) if release else (404, {}, {"message": "Not Found"})
            if parts[:2] == ["releases", "tags"] and len(parts) == 3:
                tag = urllib.parse.unquote(parts[2])
                found = [r for r in self.releases.values() if r["tag_name"] == tag and not r["draft"]]
                return (200, {}, self.release_view(found[0])) if found else (404, {}, {"message": "Not Found"})
            if parts[:2] == ["releases", "assets"] and len(parts) == 3:
                asset = self.assets.get(int(parts[2]))
                if asset is None or not visible(self.releases[asset["release"]]):
                    return 404, {}, {"message": "Not Found"}
                if accept == "application/octet-stream":
                    return 302, {"Location": f"{self.origin('downloads')}/assets/{asset['id']}"}, None
                return 200, {}, self.asset_view(asset)
            if parts[0] == "releases" and len(parts) == 2:
                release = self.releases.get(int(parts[1]))
                return (200, {}, self.release_view(release)) if release and visible(release) else (404, {}, {"message": "Not Found"})
            if route == "/rules/branches/main":
                rules = [{"type": "required_status_checks", "ruleset_id": 1,
                          "parameters": {"required_status_checks": self.required,
                                         "strict_required_status_checks_policy": False}}]
                return 200, {}, rules if self.required else []
            if parts[:2] == ["rules", "branches"] and len(parts) > 2:
                return 200, {}, self.branch_rules("/".join(urllib.parse.unquote(part) for part in parts[2:]))
            if parts[0] == "attestations" and len(parts) == 2 and parts[1].startswith("sha256:"):
                # The release App's token holds contents only, and GitHub needs Attestations: read for
                # a credential; without one, a public repository's are anyone's to read.
                if identity == "app":
                    return 403, {}, {"message": "Resource not accessible by integration"}
                if identity is None and not self.public:
                    return 404, {}, {"message": "Not Found"}
                # A public repository's attestations: anyone may read them. None found is a 404.
                stored = self.attestations.get(parts[1].removeprefix("sha256:"), [])
                size = min(int(query.get("per_page", ["30"])[0]), 100)
                return (200, {}, {"attestations": stored[:size]}) if stored else (404, {}, {"message": "Not Found"})
            if parts[0] == "commits" and parts[2:] == ["check-runs"]:
                runs = [run for run in self.check_runs if run["head_sha"] == parts[1]]
                return self.paged(route, query, runs, key="check_runs")
            if route == "/actions/runs":
                suite = int(query.get("check_suite_id", ["0"])[0])
                runs = [self.workflow_runs[suite]] if suite in self.workflow_runs else []
                return self.paged(route, query, runs, key="workflow_runs")
            if parts[0] == "commits" and parts[2:] == ["pulls"]:
                return 200, {}, self.pulls.get(parts[1], [])
            if parts[:2] == ["git", "commits"] and len(parts) == 3:
                tree = self.git("rev-parse", "--verify", "--quiet", f"{parts[2]}^{{tree}}")
                return (200, {}, {"sha": parts[2], "tree": {"sha": tree.stdout.strip()}}) if tree.returncode == 0 \
                    else (404, {}, {"message": "Not Found"})
            if route == "/rulesets":
                return self.paged(route, query, [{key: ruleset[key] for key in ("id", "name", "target", "enforcement", "source_type")}
                                                 for ruleset in self.rulesets])
            if parts[0] == "rulesets" and len(parts) == 2:
                ruleset = next((r for r in self.rulesets if r["id"] == int(parts[1])), None)
                if ruleset is None:
                    return 404, {}, {"message": "Not Found"}
                # The bypass list is shown only to administrators; the caller learns whether it may bypass.
                view = {key: value for key, value in ruleset.items() if key != "bypass_actors" or identity == "admin"}
                view.update({key: ruleset_time(view[key], identity) for key in ("created_at", "updated_at")})
                if identity is not None:
                    bypasses = identity == "app" and any(actor["actor_type"] == "Integration" and actor["actor_id"] == APP_ID
                                                         for actor in ruleset["bypass_actors"])
                    view["current_user_can_bypass"] = "always" if bypasses else "never"
                return 200, {}, view
            return 404, {}, {"message": "Not Found"}
        if not writer:
            return 404 if identity is None else 403, {}, {"message": "Resource not accessible by integration"}
        fields = json.loads(body) if body else {}
        self.writes.append((identity or "", method, route))
        if method == "POST" and route == "/releases":
            release = self.add_release(fields["tag_name"], draft=bool(fields.get("draft")),
                                       prerelease=bool(fields.get("prerelease")), name=fields.get("name") or "",
                                       body=fields.get("body") or "", target_commitish=fields.get("target_commitish") or "main")
            if not release["draft"]:
                self.publish(release, fields)
            return 201, {}, self.release_view(release)
        if parts[:2] == ["releases", "assets"] and len(parts) == 3 and method == "DELETE":
            asset = self.assets.get(int(parts[2]))
            if asset is None:
                return 404, {}, {"message": "Not Found"}
            owner = self.releases[asset["release"]]
            if owner["immutable"]:
                return 422, {}, {"message": "Validation Failed", "errors": [{"code": "immutable"}]}
            with self.lock:
                owner["assets"].remove(asset["id"])
                del self.assets[asset["id"]]
            return 204, {}, None
        if parts[0] == "releases" and len(parts) == 2 and method in ("PATCH", "DELETE"):
            release = self.releases.get(int(parts[1]))
            if release is None:
                return 404, {}, {"message": "Not Found"}
            if method == "DELETE":
                if not release["draft"]:
                    return 422, {}, {"message": "Validation Failed", "errors": [{"code": "custom"}]}
                with self.lock:
                    for identifier in release["assets"]:
                        del self.assets[identifier]
                    del self.releases[release["id"]]
                return 204, {}, None
            if release["immutable"] and ("draft" in fields or "tag_name" in fields or "target_commitish" in fields):
                return 422, {}, {"message": "Validation Failed", "errors": [{"code": "immutable"}]}
            if release["draft"] and "tag_name" not in fields and fields.get("draft") is False:
                # Not known: which tag GitHub gives a draft published without naming one. Nothing may rely on it.
                return 422, {}, {"message": "Validation Failed", "errors": [{"code": "missing_field"}]}
            for key in ("name", "body", "prerelease", "target_commitish", "tag_name"):
                if key in fields:
                    release[key] = fields[key]
            # GitHub keeps a draft's tag only while every edit names it: any other edit makes the draft
            # `untagged-<hash>`, which nothing finds by its tag.
            if release["draft"] and "tag_name" not in fields:
                release["tag_name"] = f"untagged-{hashlib.sha256(str(release['id']).encode()).hexdigest()[:20]}"
            if fields.get("draft") is False and release["draft"]:
                self.publish(release, fields)
            return 200, {}, self.release_view(release)
        return 404, {}, {"message": "Not Found"}

    def publish(self, release: dict, fields: dict) -> None:
        """What GitHub does when a release is published: its tag is made from the target if it does not
        exist, it becomes immutable when the repository says so, and it may become the latest."""
        if self.ref(f"refs/tags/{release['tag_name']}") is None:
            target = self.ref(release["target_commitish"]) or self.ref(f"refs/heads/{release['target_commitish']}")
            if target is not None:
                self.git("update-ref", f"refs/tags/{release['tag_name']}", target)
        release["draft"] = False
        release["immutable"] = self.immutable_releases
        if fields.get("make_latest", "true") == "true" and not release["prerelease"]:
            self.latest = release["id"]

    def upload(self, route: str, query: dict, body: bytes, identity: str | None) -> tuple[int, dict, object]:
        parts = route.strip("/").split("/")
        if identity not in WRITERS:
            return 403, {}, {"message": "Resource not accessible by integration"}
        if parts[0] != "releases" or parts[2:] != ["assets"] or "name" not in query:
            return 404, {}, {"message": "Not Found"}
        release = self.releases.get(int(parts[1]))
        if release is None:
            return 404, {}, {"message": "Not Found"}
        self.writes.append((identity or "", "POST", f"{route}?name={query['name'][0]}"))
        if release["immutable"]:
            return 422, {}, {"message": "Validation Failed", "errors": [{"code": "immutable"}]}
        if query["name"][0] in self.asset_names(release):
            return 422, {}, {"message": "Validation Failed", "errors": [{"resource": "ReleaseAsset", "code": "already_exists", "field": "name"}]}
        return 201, {}, self.asset_view(self.put_asset(release, query["name"][0], body))

    def paged(self, route: str, query: dict, items: list, key: str | None = None) -> tuple[int, dict, object]:
        size = min(int(query.get("per_page", ["30"])[0]), self.page_size)
        page = int(query.get("page", ["1"])[0])
        chunk = items[(page - 1) * size: page * size]
        headers = {}
        if page * size < len(items):
            following = {key: values[0] for key, values in query.items()}
            following["page"] = str(page + 1)
            headers["Link"] = (f'<{self.origin("api")}/repos/{self.repository}{route}?'
                               f'{urllib.parse.urlencode(following)}>; rel="next"')
        return 200, headers, chunk if key is None else {"total_count": len(items), key: chunk}

    # ---- Git ----------------------------------------------------------------------------------------

    def git_http(self, handler: http.server.BaseHTTPRequestHandler, path: str, query: str, body: bytes,
                 identity: str | None) -> tuple[int, dict, bytes]:
        pushing = path.endswith("/git-receive-pack") or "service=git-receive-pack" in query
        if pushing and identity not in WRITERS:
            return 403 if identity else 401, {"WWW-Authenticate": 'Basic realm="GitHub"'} if not identity else {}, b""
        if pushing and path.endswith("/git-receive-pack"):
            self.writes.append((identity or "", "PUSH", path))
        self.rules_file.write_text(json.dumps({"rulesets": self.rulesets, "appId": APP_ID,
                                                 "pushFileLimit": self.push_file_limit}), encoding="utf-8")
        environment = {
            "PATH": os.environ.get("PATH", ""), "GIT_PROJECT_ROOT": str(self.root), "GIT_HTTP_EXPORT_ALL": "1",
            "PATH_INFO": path, "QUERY_STRING": query, "REQUEST_METHOD": handler.command,
            "CONTENT_TYPE": handler.headers.get("Content-Type", ""), "CONTENT_LENGTH": str(len(body)),
            "REMOTE_ADDR": "127.0.0.1", "FAKE_GITHUB_RULES": str(self.rules_file),
            "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": os.devnull, "HOME": str(self.root),
        }
        if identity:
            environment["REMOTE_USER"] = identity
        for header, variable in (("Content-Encoding", "HTTP_CONTENT_ENCODING"), ("Git-Protocol", "GIT_PROTOCOL")):
            if handler.headers.get(header):
                environment[variable] = handler.headers[header]
        result = subprocess.run(["git", "http-backend"], input=body, env=environment, capture_output=True)
        head, _, payload = result.stdout.partition(b"\r\n\r\n")
        status, headers = 200, {}
        for line in head.decode("latin-1").split("\r\n"):
            name, _, value = line.partition(":")
            if name.lower() == "status":
                status = int(value.strip().split()[0])
            elif name:
                headers[name] = value.strip()
        return status, headers, payload


def _handler(name: str, fake: FakeGitHub):
    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *_args) -> None:
            pass

        def identity(self) -> str | None:
            header = self.headers.get("Authorization") or ""
            if header.startswith("Bearer "):
                return IDENTITIES.get(header.removeprefix("Bearer "))
            if header.startswith("Basic "):
                import base64
                user, _, password = base64.b64decode(header.removeprefix("Basic ")).decode().partition(":")
                return IDENTITIES.get(password) if user == "x-access-token" else None
            return None

        def body(self) -> bytes:
            if self.headers.get("Transfer-Encoding", "").lower() == "chunked":
                data = b""
                while True:
                    size = int(self.rfile.readline().split(b";")[0].strip(), 16)
                    if size == 0:
                        self.rfile.readline()
                        return data
                    data += self.rfile.read(size)
                    self.rfile.readline()
            return self.rfile.read(int(self.headers.get("Content-Length") or 0))

        def send(self, status: int, headers: dict[str, str], payload: object) -> None:
            data = payload if isinstance(payload, bytes) else b"" if payload is None else json.dumps(payload).encode()
            self.send_response(status)
            headers = {"Content-Type": "application/json", **headers} if not isinstance(payload, bytes) else headers
            for key, value in headers.items():
                self.send_header(key, value)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def handle_any(self) -> None:
            parts = urllib.parse.urlsplit(self.path)
            path, query = parts.path, urllib.parse.parse_qs(parts.query)
            body = self.body()
            fake.requests.append((name, self.command, path, self.headers.get("Authorization")))
            if fake.intercept is not None:
                answer = fake.intercept(name, self.command, path)
                if answer is not None:
                    return self.send(*answer)
            identity = self.identity()
            prefix = f"/repos/{fake.repository}"
            with fake.lock:
                if name == "api" and path.startswith(prefix):
                    return self.send(*fake.api(self.command, path.removeprefix(prefix) or "/", query, body,
                                               identity, self.headers.get("Accept", "")))
                if name == "uploads" and path.startswith(prefix) and self.command == "POST":
                    return self.send(*fake.upload(path.removeprefix(prefix), query, body, identity))
                if name == "downloads" and path.startswith("/assets/"):
                    asset = fake.assets.get(int(path.rsplit("/", 1)[1]))
                    return self.send(200, {"Content-Type": "application/octet-stream"}, asset["data"]) if asset \
                        else self.send(404, {}, {"message": "Not Found"})
                download = f"/{fake.repository}/releases/download/"
                if name == "web" and path.startswith(download):
                    tag, _, file = path.removeprefix(download).partition("/")
                    found = [r for r in fake.releases.values()
                             if r["tag_name"] == urllib.parse.unquote(tag) and not r["draft"]]
                    for identifier in found[0]["assets"] if found else []:
                        if fake.assets[identifier]["name"] == urllib.parse.unquote(file):
                            return self.send(302, {"Location": f"{fake.origin('downloads')}/assets/{identifier}"}, None)
                    return self.send(404, {}, {"message": "Not Found"})
            if name == "web" and path.startswith(f"/{fake.repository}.git/"):
                return self.send(*fake.git_http(self, path, parts.query, body, identity))
            self.send(404, {}, {"message": "Not Found"})

        do_GET = do_POST = do_PATCH = do_DELETE = do_PUT = handle_any  # noqa: N815

    return Handler
