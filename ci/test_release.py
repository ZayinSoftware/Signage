#!/usr/bin/env python3
"""The release automation, end to end, offline: `ci/release.py` against a local bare Git repository
standing in for Zayin/Signage and a fake Gitea API. No real server, credential, or tag is touched.

Every phase runs as the workflow runs it (`python3 ci/release.py <phase>`, inputs in the environment),
from a clone of a repository holding Signage's real versioned files. The Module Package the gate would
build is stood in for by a bundle with the same six files and the same bound metadata (the real
package and its install into Ekklesia are proven by the workflow's own gate: docs/releasing.md).

    python3 -m unittest ci/test_release.py
"""

from __future__ import annotations

import gzip
import hashlib
import http.server
import io
import json
import os
import shutil
import socketserver
import subprocess
import sys
import tarfile
import tempfile
import threading
import unittest
import urllib.parse
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
sys.path.insert(0, str(HERE))
import release_version as versions  # noqa: E402

RELEASE = HERE / "release.py"
TOKEN = "test-release-token-not-a-secret"
MAINTAINER = "jpeet1218"
CONTEXTS = [f"CI / {job} (pull_request)" for job in ("lint", "typecheck", "test", "build", "integration", "package")]
SEEDED = (*versions.VERSION_FILES, ".github/release-maintainers.txt")


def run(*args: str, cwd: Path, env: dict[str, str] | None = None, check: bool = True) -> subprocess.CompletedProcess:
    result = subprocess.run(args, cwd=cwd, env=env, capture_output=True, text=True)
    if check and result.returncode != 0:
        raise AssertionError(f"{args} failed:\n{result.stdout}\n{result.stderr}")
    return result


def git(cwd: Path, *args: str) -> str:
    return run("git", *args, cwd=cwd, env={**os.environ, **IDENTITY}).stdout.strip()


IDENTITY = {
    "GIT_AUTHOR_NAME": "Maintainer", "GIT_AUTHOR_EMAIL": "maintainer@example.invalid",
    "GIT_COMMITTER_NAME": "Maintainer", "GIT_COMMITTER_EMAIL": "maintainer@example.invalid",
    "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1",
}


# ---------------------------------------------------------------------------------------------------
# A fake Gitea: releases, assets, branch protection, and commit statuses, all in memory.
# ---------------------------------------------------------------------------------------------------


class Gitea:
    def __init__(self) -> None:
        self.releases: dict[int, dict] = {}
        self.blobs: dict[str, bytes] = {}
        self.statuses: dict[str, dict[str, str]] = {}
        self.writes: list[tuple[str, str]] = []
        self.downloads: list[str | None] = []
        self.authorizations: set[str | None] = set()
        self.next_id = 1
        self.base = ""

    def release_view(self, release: dict) -> dict:
        return {**release, "assets": [
            {"id": index, "name": name, "browser_download_url": f"{self.base}/attachments/{release['id']}/{urllib.parse.quote(name)}"}
            for index, name in enumerate(release["assetNames"], 1)
        ]}

    def add_release(self, **fields) -> dict:
        release = {"id": self.next_id, "draft": True, "prerelease": True, "name": "", "body": "",
                   "target_commitish": "main", "assetNames": [], **fields}
        self.releases[release["id"]] = release
        self.next_id += 1
        return release

    def put_asset(self, release: dict, name: str, data: bytes) -> None:
        release["assetNames"].append(name)
        self.blobs[f"{release['id']}/{name}"] = data

    def drop_asset(self, release: dict, name: str) -> None:
        release["assetNames"].remove(name)
        del self.blobs[f"{release['id']}/{name}"]


def handler_for(gitea: Gitea):
    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *_args) -> None:
            pass

        def answer(self, status: int, body: object = None) -> None:
            data = b"" if body is None else json.dumps(body).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def route(self) -> tuple[str, dict[str, list[str]]]:
            parts = urllib.parse.urlsplit(self.path)
            return parts.path.removeprefix("/api/v1/repos/Zayin/Signage"), urllib.parse.parse_qs(parts.query)

        def do_GET(self) -> None:  # noqa: N802
            path, query = self.route()
            if path.startswith("/attachments/"):
                gitea.downloads.append(self.headers.get("Authorization"))
                data = gitea.blobs.get(urllib.parse.unquote(path.removeprefix("/attachments/")))
                if data is None:
                    return self.answer(404)
                self.send_response(200)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
                return
            gitea.authorizations.add(self.headers.get("Authorization"))
            if path == "/releases":
                page, limit = int(query.get("page", ["1"])[0]), int(query.get("limit", ["30"])[0])
                listed = sorted(gitea.releases.values(), key=lambda release: -release["id"])
                return self.answer(200, [gitea.release_view(r) for r in listed[(page - 1) * limit: page * limit]])
            if path.startswith("/releases/"):
                release = gitea.releases.get(int(path.rsplit("/", 1)[1]))
                return self.answer(200, gitea.release_view(release)) if release else self.answer(404)
            if path == "/branches/main":
                return self.answer(200, {"name": "main", "status_check_contexts": CONTEXTS})
            if path.startswith("/commits/") and path.endswith("/status"):
                sha = path.split("/")[2]
                return self.answer(200, {"statuses": [
                    {"context": context, "status": status} for context, status in gitea.statuses.get(sha, {}).items()
                ]})
            self.answer(404)

        def body(self) -> bytes:
            return self.rfile.read(int(self.headers.get("Content-Length") or 0))

        def do_POST(self) -> None:  # noqa: N802
            path, query = self.route()
            gitea.authorizations.add(self.headers.get("Authorization"))
            gitea.writes.append(("POST", path))
            data = self.body()
            if path == "/releases":
                fields = json.loads(data)
                release = gitea.add_release(**{key: fields[key] for key in ("tag_name", "name", "body", "draft", "prerelease", "target_commitish")})
                return self.answer(201, gitea.release_view(release))
            if path.startswith("/releases/") and path.endswith("/assets"):
                release = gitea.releases[int(path.split("/")[2])]
                boundary = self.headers["Content-Type"].split("boundary=", 1)[1].encode()
                payload = data.split(b"\r\n\r\n", 1)[1].rsplit(b"\r\n--" + boundary + b"--", 1)[0]
                gitea.put_asset(release, query["name"][0], payload)
                return self.answer(201, {"name": query["name"][0]})
            self.answer(404)

        def do_PATCH(self) -> None:  # noqa: N802
            path, _ = self.route()
            gitea.authorizations.add(self.headers.get("Authorization"))
            gitea.writes.append(("PATCH", path))
            release = gitea.releases.get(int(path.rsplit("/", 1)[1]))
            if release is None:
                return self.answer(404)
            release.update(json.loads(self.body()))
            self.answer(200, gitea.release_view(release))

    return Handler


# ---------------------------------------------------------------------------------------------------
# A repository like Signage's, a clone to run the release in, and the gate's bundle.
# ---------------------------------------------------------------------------------------------------


class Fixture:
    """A bare `origin` whose main holds Signage's real versioned files at `0.0.0-development` (ADR 0010),
    with releases v0.1.5 and v0.2.0, each tagged on a release commit off main, as the workflow makes
    them: released versions exist only in tags and releases, never on main."""

    def __init__(self, directory: Path, gitea: Gitea, server: str) -> None:
        self.directory = directory
        self.gitea = gitea
        self.server = server
        self.origin = directory / "origin.git"
        self.seed = directory / "seed"
        run("git", "init", "--quiet", "--bare", "--initial-branch=main", str(self.origin), cwd=directory)
        run("git", "init", "--quiet", "--initial-branch=main", str(self.seed), cwd=directory)
        for path in SEEDED:
            target = self.seed / path
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / path, target)
        self.set_version(self.seed, versions.DEVELOPMENT_VERSION)
        (self.seed / "CHANGES.md").write_text("start\n", encoding="utf-8")
        git(self.seed, "add", "-A")
        git(self.seed, "commit", "--quiet", "-m", "feat: the 0.1.5 work")
        self.tag_release("0.1.5")
        self.add_change("Merge pull request 'feat: the 0.2.0 work' (#20) from f into main", push=False)
        self.tag_release("0.2.0")
        self.add_change("Merge pull request 'feat: adopt manifest 10' (#34) from feat/manifest-10 into main", push=False)
        git(self.seed, "push", "--quiet", str(self.origin), "main", "--tags")
        self.passed(self.main())

    def tag_release(self, version: str) -> None:
        """A release commit off main's tip (the version edit, nothing else), tagged, as the workflow makes it."""
        git(self.seed, "checkout", "--quiet", "--detach")
        self.set_version(self.seed, version)
        git(self.seed, "commit", "--quiet", "-am", f"chore(release): {version}")
        git(self.seed, "tag", f"v{version}")
        git(self.seed, "checkout", "--quiet", "main")

    @staticmethod
    def set_version(checkout: Path, version: str) -> None:
        versions.apply(checkout, version)

    def add_change(self, subject: str, push: bool = True) -> str:
        with (self.seed / "CHANGES.md").open("a", encoding="utf-8") as handle:
            handle.write(f"{subject}\n")
        git(self.seed, "commit", "--quiet", "-am", subject)
        if push:
            git(self.seed, "push", "--quiet", str(self.origin), "main")
        return git(self.seed, "rev-parse", "HEAD")

    def main(self) -> str:
        return git(self.origin, "rev-parse", "refs/heads/main")

    def refs(self) -> dict[str, str]:
        listed = git(self.origin, "for-each-ref", "--format=%(refname) %(objectname)")
        return dict(line.split(" ", 1) for line in listed.splitlines())

    def passed(self, sha: str, status: str = "success") -> None:
        self.gitea.statuses[sha] = {context.replace("(pull_request)", "(push)"): status for context in CONTEXTS}

    def clone(self, name: str, at: str | None = None) -> Path:
        checkout = self.directory / name
        if checkout.exists():
            shutil.rmtree(checkout)
        run("git", "clone", "--quiet", str(self.origin), str(checkout), cwd=self.directory)
        if at:
            git(checkout, "checkout", "--quiet", "--detach", at)
        return checkout

    def environment(self, checkout: Path, **overrides: str) -> dict[str, str]:
        values = {
            **os.environ, **IDENTITY,
            "GITHUB_SERVER_URL": self.server,
            "GITHUB_REPOSITORY": "Zayin/Signage",
            "GITHUB_REF": "refs/heads/main",
            "GITHUB_SHA": git(checkout, "rev-parse", "HEAD"),
            "GITHUB_RUN_ID": "4242",
            "GITHUB_OUTPUT": str(checkout / "github-output.txt"),
            "RELEASE_GIT_REMOTE": str(self.origin),
            "RELEASE_TOKEN": TOKEN,
            "RELEASE_ACTOR": MAINTAINER,
            "RELEASE_VERSION": "0.3.0",
            "RELEASE_TITLE": "",
            "RELEASE_NOTES": "",
            "RELEASE_PRERELEASE": "true",
            "RELEASE_DRY_RUN": "false",
        }
        values.update(overrides)
        return values


def gate_bundle(checkout: Path, out: Path, version: str, commit: str, *, manifest: dict | None = None,
                package_version: str | None = None) -> Path:
    """The six files `ci/package.sh` and the corresponding-source tool leave for a release: a package
    holding the commit's manifest and metadata binding version and revision, and its source files."""
    out.mkdir(parents=True, exist_ok=True)
    name = f"signage-{version}-linux-x64-glibc"
    package = out / f"{name}.tar.gz"
    # Deterministic, as Ekklesia's packer writes it: the same commit packs to the same bytes.
    with package.open("wb") as raw, gzip.GzipFile(fileobj=raw, mode="wb", mtime=0) as zipped, \
            tarfile.open(fileobj=zipped, mode="w") as archive:
        for member, payload in {
            "signage/ekklesia.package.json": {"module": {"id": "signage", "version": package_version or version},
                                              "provenance": {"revision": commit}},
            "signage/ekklesia.module.json": manifest if manifest is not None else json.loads((checkout / "ekklesia.module.json").read_text()),
        }.items():
            data = json.dumps(payload).encode()
            info = tarfile.TarInfo(member)
            info.size = len(data)
            archive.addfile(info, io.BytesIO(data))
    digest = lambda path: hashlib.sha256(path.read_bytes()).hexdigest()  # noqa: E731
    (out / f"{package.name}.sha256").write_text(f"{digest(package)}  {package.name}\n", encoding="utf-8")
    source = out / f"{name}-corresponding-source.tar.gz"
    source.write_bytes(f"corresponding source of {commit}".encode())
    (out / f"{source.name}.sha256").write_text(f"{digest(source)}  {source.name}\n", encoding="utf-8")
    (out / f"{name}.redistribution.json").write_text(json.dumps({
        "package": {"file": package.name, "sha256": digest(package)},
        "correspondingSource": {"file": source.name, "sha256": digest(source)},
    }), encoding="utf-8")
    (out / f"{name}.source-notice.txt").write_text("source notice\n", encoding="utf-8")
    return out


class ReleaseTest(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.gitea = Gitea()
        server = socketserver.ThreadingTCPServer(("127.0.0.1", 0), handler_for(self.gitea))
        server.daemon_threads = True
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(lambda: (server.shutdown(), server.server_close()))
        host, port = server.server_address
        self.gitea.base = f"http://{host}:{port}/api/v1/repos/Zayin/Signage"
        self.fixture = Fixture(Path(self.temporary.name), self.gitea, f"http://{host}:{port}")
        self.outputs: list[str] = []

    # The workflow, phase by phase. `prepare` runs in one checkout; `publish` in a fresh one, receiving
    # only the artifact directory, as the two jobs do.

    def phase(self, checkout: Path, name: str, *args: str, ok: bool = True, **env: str) -> subprocess.CompletedProcess:
        result = run(sys.executable, str(RELEASE), name, *args, cwd=checkout,
                     env=self.fixture.environment(checkout, **env), check=False)
        self.outputs.append(result.stdout + result.stderr)
        if ok and result.returncode != 0:
            self.fail(f"release.py {name} failed:\n{result.stdout}\n{result.stderr}")
        if not ok:
            self.assertNotEqual(result.returncode, 0, f"release.py {name} should have refused:\n{result.stdout}")
        return result

    def prepare(self, version: str = "0.3.0", *, bundle=gate_bundle, **env: str) -> tuple[Path, dict]:
        checkout = self.fixture.clone("prepare")
        env = {"RELEASE_VERSION": version, **env}
        self.phase(checkout, "plan", **env)
        self.phase(checkout, "commit", **env)
        committed = json.loads((checkout / "build/release-prepared/commit.json").read_text())
        git(checkout, "checkout", "--quiet", "--detach", committed["commit"])
        self.phase(checkout, "check", **env)
        assets = bundle(checkout, checkout.parent / "gate-assets", version, committed["commit"])
        self.phase(checkout, "seal", str(assets), **env)
        shutil.rmtree(assets)
        return checkout, committed

    def publish(self, prepared: Path, *, finalize: bool = True, **env: str) -> Path:
        checkout = self.fixture.clone("publish")
        shutil.copytree(prepared / "build/release-prepared", checkout / "build/release-prepared")
        self.phase(checkout, "record", **env)
        if finalize:
            self.phase(checkout, "finalize", **env)
        return checkout

    def release(self, version: str = "0.3.0", **env: str) -> dict:
        prepared, committed = self.prepare(version, **env)
        self.publish(prepared, RELEASE_VERSION=version)
        return committed

    def release_for(self, tag: str) -> dict:
        return next(release for release in self.gitea.releases.values() if release.get("tag_name") == tag)

    def tearDown(self) -> None:
        for output in self.outputs:
            self.assertNotIn(TOKEN, output, "the release credential reached the output")

    # -----------------------------------------------------------------------------------------------

    def test_releases_0_3_0_while_main_still_declares_0_2_0(self) -> None:
        main = self.fixture.main()
        committed = self.release("0.3.0")
        commit = committed["commit"]
        origin = self.fixture.origin

        # The release commit is main's tip plus exactly the version edit, and main is untouched.
        self.assertEqual(git(origin, "rev-parse", f"{commit}^"), main)
        self.assertEqual(self.fixture.main(), main)
        self.assertEqual(json.loads(git(origin, "show", "main:package.json"))["version"], versions.DEVELOPMENT_VERSION)
        self.assertEqual(sorted(git(origin, "diff", "--name-only", main, commit).splitlines()), sorted(versions.VERSION_FILES))
        diff = git(origin, "diff", "--unified=0", main, commit)
        changed = [line for line in diff.splitlines() if line[:1] in "+-" and not line.startswith(("+++", "---"))]
        self.assertEqual(sorted(changed), sorted([
            '-  "version": "0.0.0-development",', '+  "version": "0.3.0",',
            '-  "version": "0.0.0-development",', '+  "version": "0.3.0",',
            '-export const SIGNAGE_VERSION = "0.0.0-development";', '+export const SIGNAGE_VERSION = "0.3.0";',
        ]))
        for path in versions.VERSION_FILES:
            self.assertEqual(versions.stated_versions(lambda p: git(origin, "show", f"{commit}:{p}") + "\n")[path], "0.3.0")

        # Ekklesia compatibility is the commit's own, unchanged by the version.
        released = json.loads(git(origin, "show", f"{commit}:ekklesia.module.json"))
        before = json.loads(git(origin, "show", f"{main}:ekklesia.module.json"))
        self.assertEqual(released["compatibility"], before["compatibility"])
        # The range main declares (today >=0.2.10 <0.3.0): a newer Signage never widens it by itself.
        self.assertEqual(released["compatibility"], json.loads((ROOT / "ekklesia.module.json").read_text())["compatibility"])
        self.assertEqual(released["manifestVersion"], 10)
        self.assertEqual({key: value for key, value in released.items() if key != "version"},
                         {key: value for key, value in before.items() if key != "version"})

        # Who made it, and how it says so.
        self.assertEqual(git(origin, "log", "-1", "--format=%an <%ae>|%cn <%ce>", commit),
                         "Signage release workflow <release@signage.invalid>|Signage release workflow <release@signage.invalid>")
        message = git(origin, "log", "-1", "--format=%B", commit)
        self.assertTrue(message.startswith("chore(release): 0.3.0\n\nVersion edit only: the release of "))
        self.assertIn(f"Started by {MAINTAINER}; workflow run 4242.", message)

        # Branch, tag, and release, all at the release commit, with the six assets.
        refs = self.fixture.refs()
        self.assertEqual(refs["refs/heads/release/v0.3.0"], commit)
        self.assertEqual(refs["refs/tags/v0.3.0"], commit)
        release = self.release_for("v0.3.0")
        self.assertFalse(release["draft"])
        self.assertTrue(release["prerelease"])
        self.assertEqual(release["target_commitish"], commit)
        self.assertEqual(release["name"], "Signage v0.3.0")
        self.assertIn("feat: adopt manifest 10 (#34)", release["body"])
        self.assertEqual(sorted(release["assetNames"]), sorted([
            "signage-0.3.0-linux-x64-glibc.tar.gz", "signage-0.3.0-linux-x64-glibc.tar.gz.sha256",
            "signage-0.3.0-linux-x64-glibc-corresponding-source.tar.gz",
            "signage-0.3.0-linux-x64-glibc-corresponding-source.tar.gz.sha256",
            "signage-0.3.0-linux-x64-glibc.redistribution.json", "signage-0.3.0-linux-x64-glibc.source-notice.txt",
        ]))
        # Each asset was read back as anyone would: without a credential.
        self.assertIn(None, self.gitea.downloads)
        self.assertEqual(self.gitea.authorizations - {None}, {f"token {TOKEN}"})

    def test_later_versions_follow_the_highest_release_not_main(self) -> None:
        self.release("0.3.0")
        # main still states 0.0.0-development; the next release follows 0.3.0, the highest release tag.
        self.fixture.passed(self.fixture.add_change("fix: something after 0.3.0"))
        refused = self.phase(self.fixture.clone("refused"), "plan", ok=False, RELEASE_VERSION="0.2.1")
        self.assertIn("does not follow 0.3.0", refused.stderr)
        committed = self.release("0.3.1")
        self.assertEqual(self.fixture.refs()["refs/tags/v0.3.1"], committed["commit"])
        self.assertEqual(json.loads(git(self.fixture.origin, "show", "v0.3.1:package.json"))["version"], "0.3.1")
        self.fixture.passed(self.fixture.add_change("feat: a minor"))
        self.release("0.4.0")
        self.fixture.passed(self.fixture.add_change("feat: a major"))
        self.release("1.0.0", RELEASE_PRERELEASE="false")
        self.assertFalse(self.release_for("v1.0.0")["prerelease"])
        # Generated notes cover only what came since the previous release.
        body = self.release_for("v1.0.0")["body"]
        self.assertIn("feat: a major", body)
        self.assertNotIn("feat: a minor", body)
        self.assertEqual(json.loads(git(self.fixture.origin, "show", "main:package.json"))["version"], versions.DEVELOPMENT_VERSION)

    def test_a_dry_run_validates_and_builds_but_changes_nothing(self) -> None:
        before = self.fixture.refs()
        prepared, committed = self.prepare("0.3.0", RELEASE_DRY_RUN="true")
        self.assertIn("mode=dry-run", (prepared / "github-output.txt").read_text())
        self.assertTrue((prepared / "build/release-prepared/release-state.json").is_file())
        self.assertTrue((prepared / "build/release-prepared/release.bundle").is_file())
        self.assertEqual(self.fixture.refs(), before)
        self.assertEqual(self.gitea.writes, [])
        self.assertEqual(self.gitea.releases, {})
        # The release commit exists only in the run's own checkout and bundle.
        self.assertNotEqual(run("git", "cat-file", "-e", committed["commit"], cwd=self.fixture.origin, check=False).returncode, 0)
        # A dry run may be rehearsed on another branch, where an actual release is refused.
        feature = self.fixture.clone("feature")
        self.phase(feature, "plan", RELEASE_DRY_RUN="true", GITHUB_REF="refs/heads/feature")
        refused = self.phase(feature, "plan", ok=False, GITHUB_REF="refs/heads/feature")
        self.assertIn("runs only on main", refused.stderr)
        self.assertEqual(self.gitea.writes, [])

    def test_existing_versions_and_malformed_requests_are_refused(self) -> None:
        checkout = self.fixture.clone("refused")
        cases = {
            "0.2.0": "already exists",
            "0.1.5": "already exists",
            "v0.3.0": "is not a release version",
            "0.3": "is not a release version",
            "0.3.0-rc.1": "is not a release version",
            "0.30.0": "does not follow 0.2.0",
            "0.2.2": "does not follow 0.2.0",
        }
        for version, reason in cases.items():
            with self.subTest(version=version):
                refused = self.phase(checkout, "plan", ok=False, RELEASE_VERSION=version)
                self.assertIn(reason, refused.stderr)
        self.assertEqual(self.gitea.writes, [])

    def test_a_tag_and_release_made_by_hand_are_refused_not_adopted(self) -> None:
        # What happened to 0.3.0: a published release, and its tag at main, whose files state no release.
        main = self.fixture.main()
        git(self.fixture.origin, "tag", "v0.3.0", main)
        self.gitea.add_release(tag_name="v0.3.0", name="Signage v0.3.0 — by hand", draft=False)
        before = self.fixture.refs()
        refused = self.phase(self.fixture.clone("refused"), "plan", ok=False)
        self.assertIn("Tag v0.3.0 already exists and no release/v0.3.0 branch records it", refused.stderr)
        self.assertIn("A tag or release made by hand", refused.stderr)
        self.assertEqual(self.fixture.refs(), before)
        self.assertEqual(self.gitea.writes, [])

        # The documented recovery: the maintainer removes both, keeping the notes as a draft. The
        # workflow then releases 0.3.0 with those notes, at a commit that states 0.3.0.
        del self.gitea.releases[self.release_for("v0.3.0")["id"]]
        git(self.fixture.origin, "tag", "-d", "v0.3.0")
        hand = self.gitea.add_release(tag_name="v0.3.0", name="Signage v0.3.0 — by hand", body="Notes written by hand.")
        committed = self.release("0.3.0")
        self.assertEqual(self.fixture.refs()["refs/tags/v0.3.0"], committed["commit"])
        release = self.release_for("v0.3.0")
        self.assertEqual(release["id"], hand["id"])
        self.assertEqual(release["body"], "Notes written by hand.")
        self.assertEqual(release["name"], "Signage v0.3.0 — by hand")

    def test_only_a_listed_maintainer_on_a_passed_main_tip_may_release(self) -> None:
        checkout = self.fixture.clone("refused")
        refused = self.phase(checkout, "plan", ok=False, RELEASE_ACTOR="someone-else")
        self.assertIn("is not listed in .github/release-maintainers.txt", refused.stderr)

        self.fixture.passed(self.fixture.main(), status="failure")
        refused = self.phase(checkout, "plan", ok=False)
        self.assertIn("CI has not passed", refused.stderr)

        # main moved after the run started: release main's current tip, never an older checkout.
        self.fixture.passed(self.fixture.add_change("feat: landed meanwhile"))
        refused = self.phase(checkout, "plan", ok=False)
        self.assertIn("Run the release again so it releases main's current tip", refused.stderr)
        self.assertEqual(self.gitea.writes, [])

    def test_the_version_check_runs_against_the_release_commit(self) -> None:
        # The consistency check is the release commit's: main's own development checkout fails it.
        checkout = self.fixture.clone("prepare")
        self.phase(checkout, "plan")
        self.phase(checkout, "commit")
        refused = self.phase(checkout, "check", ok=False)
        self.assertIn("The checkout is not the release commit", refused.stderr)
        self.assertIn("package.json says 0.0.0-development, not 0.3.0.", refused.stderr)
        committed = json.loads((checkout / "build/release-prepared/commit.json").read_text())
        git(checkout, "checkout", "--quiet", "--detach", committed["commit"])
        (checkout / "src/shared/version.ts").write_text('export const SIGNAGE_VERSION = "0.0.0-development";\n')
        refused = self.phase(checkout, "check", ok=False)
        self.assertIn("changes to tracked files", refused.stderr)
        self.assertIn("src/shared/version.ts says 0.0.0-development, not 0.3.0.", refused.stderr)

    def test_a_failed_or_mismatched_build_publishes_nothing(self) -> None:
        checkout = self.fixture.clone("prepare")
        self.phase(checkout, "plan")
        self.phase(checkout, "commit")
        commit = json.loads((checkout / "build/release-prepared/commit.json").read_text())["commit"]
        git(checkout, "checkout", "--quiet", "--detach", commit)
        self.phase(checkout, "check")
        main_manifest = json.loads(git(self.fixture.origin, "show", "main:ekklesia.module.json"))
        broken = {
            "nothing was built": lambda out: out.mkdir(parents=True),
            "a package that says 0.2.0": lambda out: gate_bundle(checkout, out, "0.3.0", commit, package_version="0.2.0"),
            "a package of another commit": lambda out: gate_bundle(checkout, out, "0.3.0", "b" * 40),
            "a package of another version": lambda out: gate_bundle(checkout, out, "0.2.0", commit),
            "a package holding main's development manifest": lambda out: gate_bundle(checkout, out, "0.3.0", commit, manifest=main_manifest),
            "a package claiming a wider Ekklesia range": lambda out: gate_bundle(
                checkout, out, "0.3.0", commit,
                manifest={**json.loads((checkout / "ekklesia.module.json").read_text()),
                          "compatibility": {"platform": ">=0.2.10 <0.4.0", "moduleSdk": ">=0.2.6 <0.3.0"}}),
        }
        for case, build in broken.items():
            with self.subTest(case=case):
                out = checkout.parent / "gate-assets"
                shutil.rmtree(out, ignore_errors=True)
                build(out)
                self.phase(checkout, "seal", str(out), ok=False)
                self.assertFalse((checkout / "build/release-prepared/release-state.json").exists())
        # With nothing sealed, the publish job has nothing to record.
        publish = self.fixture.clone("publish")
        shutil.copytree(checkout / "build/release-prepared", publish / "build/release-prepared")
        self.phase(publish, "record", ok=False)
        self.phase(publish, "finalize", ok=False)
        self.assertEqual(self.gitea.writes, [])
        self.assertNotIn("refs/heads/release/v0.3.0", self.fixture.refs())

    def test_an_artifact_changed_after_the_gate_is_refused(self) -> None:
        prepared, _ = self.prepare("0.3.0")
        asset = next((prepared / "build/release-prepared/assets").glob("*.tar.gz"))
        asset.write_bytes(asset.read_bytes() + b"tampered")
        publish = self.fixture.clone("publish")
        shutil.copytree(prepared / "build/release-prepared", publish / "build/release-prepared")
        refused = self.phase(publish, "record", ok=False)
        self.assertIn("is not the file the gate sealed", refused.stderr)
        self.assertEqual(self.gitea.writes, [])

    def test_an_interrupted_release_finishes_when_run_again(self) -> None:
        # Interrupted after `record`: the branch and a draft with half its assets exist, no tag.
        prepared, first = self.prepare("0.3.0")
        self.publish(prepared, finalize=False)
        draft = self.release_for("v0.3.0")
        self.assertTrue(draft["draft"])
        for name in list(draft["assetNames"])[3:]:
            self.gitea.drop_asset(draft, name)
        self.assertNotIn("refs/tags/v0.3.0", self.fixture.refs())

        # main moved on meanwhile; the rerun still finishes the recorded commit, not a new one.
        self.fixture.passed(self.fixture.add_change("feat: landed meanwhile"))
        uploads = len([write for write in self.gitea.writes if write[1].endswith("/assets")])
        second, committed = self.prepare("0.3.0")
        self.assertEqual(json.loads((second / "build/release-prepared/release-plan.json").read_text())["mode"], "resume")
        self.assertEqual(committed["commit"], first["commit"])
        self.assertFalse(committed["created"])
        self.publish(second)
        self.assertEqual(len([write for write in self.gitea.writes if write[1].endswith("/assets")]) - uploads, 3)
        self.assertEqual(self.fixture.refs()["refs/tags/v0.3.0"], first["commit"])
        self.assertFalse(self.release_for("v0.3.0")["draft"])
        self.assertEqual(len(self.gitea.releases), 1)

        # Once released, it is never released again.
        refused = self.phase(self.fixture.clone("again"), "plan", ok=False)
        self.assertIn("already released", refused.stderr)

    def test_interrupted_after_tagging_finishes_publishing(self) -> None:
        prepared, committed = self.prepare("0.3.0")
        self.publish(prepared, finalize=False)
        git(self.fixture.origin, "tag", "v0.3.0", committed["commit"])  # the tag pushed, then the run died
        again, resumed = self.prepare("0.3.0")
        self.assertEqual(resumed["commit"], committed["commit"])
        self.publish(again)
        self.assertFalse(self.release_for("v0.3.0")["draft"])

    def test_an_asset_with_other_bytes_is_never_replaced(self) -> None:
        prepared, _ = self.prepare("0.3.0")
        self.publish(prepared, finalize=False)
        draft = self.release_for("v0.3.0")
        name = draft["assetNames"][0]
        self.gitea.drop_asset(draft, name)
        self.gitea.put_asset(draft, name, b"other bytes")
        again, _ = self.prepare("0.3.0")
        publish = self.fixture.clone("publish")
        shutil.copytree(again / "build/release-prepared", publish / "build/release-prepared")
        refused = self.phase(publish, "record", ok=False)
        self.assertIn("It is not replaced", refused.stderr)
        self.assertEqual(self.gitea.blobs[f"{draft['id']}/{name}"], b"other bytes")
        self.assertNotIn("refs/tags/v0.3.0", self.fixture.refs())
        # The documented recovery: delete that file from the draft, and run again.
        self.gitea.drop_asset(draft, name)
        self.publish(publish.parent / "prepare")
        self.assertFalse(self.release_for("v0.3.0")["draft"])

    def test_a_release_branch_that_is_not_a_release_commit_is_refused(self) -> None:
        # Someone else's commit on release/v0.3.0: its tree is not main plus the version edit.
        seed = self.fixture.seed
        git(seed, "checkout", "--quiet", "-b", "other")
        versions.apply(seed, "0.3.0")
        manifest = json.loads((seed / "ekklesia.module.json").read_text())
        text = (seed / "ekklesia.module.json").read_text().replace(manifest["compatibility"]["platform"], ">=0.2.10 <0.4.0")
        (seed / "ekklesia.module.json").write_text(text)
        git(seed, "commit", "--quiet", "-am", "chore(release): 0.3.0 with a wider range")
        git(seed, "push", "--quiet", str(self.fixture.origin), "other:refs/heads/release/v0.3.0")
        refused = self.phase(self.fixture.clone("refused"), "plan", ok=False)
        self.assertIn("is not exactly its parent with the version edit applied", refused.stderr)
        self.assertEqual(self.gitea.writes, [])

    def test_a_release_published_by_hand_meanwhile_is_never_written_to(self) -> None:
        prepared, _ = self.prepare("0.3.0")
        self.gitea.add_release(tag_name="v0.3.0", name="by hand", draft=False)
        publish = self.fixture.clone("publish")
        shutil.copytree(prepared / "build/release-prepared", publish / "build/release-prepared")
        refused = self.phase(publish, "record", ok=False)
        self.assertIn("is already published", refused.stderr)
        self.assertEqual([write for write in self.gitea.writes if write[0] != "GET"], [])
        # The pushed branch alone is reversible; a later plan names the release made by hand.
        refused = self.phase(self.fixture.clone("again"), "plan", ok=False)
        self.assertIn("published by hand", refused.stderr)

    def test_the_release_needs_a_credential_to_write(self) -> None:
        prepared, _ = self.prepare("0.3.0")
        publish = self.fixture.clone("publish")
        shutil.copytree(prepared / "build/release-prepared", publish / "build/release-prepared")
        refused = self.phase(publish, "record", ok=False, RELEASE_TOKEN="")
        self.assertIn("needs a credential", refused.stderr)


    # ---- versions come from releases, not main (ADR 0010) -------------------------------------------

    def test_releases_0_3_0_then_0_3_1_and_later_without_ever_writing_main(self) -> None:
        main = self.fixture.main()
        for version in ("0.3.0", "0.3.1", "0.4.0"):
            committed = self.release(version)
            self.assertEqual(git(self.fixture.origin, "rev-parse", f"{committed['commit']}^"), main)
            self.assertEqual(json.loads(git(self.fixture.origin, "show", f"v{version}:package.json"))["version"], version)
        # main is exactly where it was, still states the development version, and nothing followed:
        # no pull request, no branch but the release branches.
        self.assertEqual(self.fixture.main(), main)
        self.assertEqual(json.loads(git(self.fixture.origin, "show", "main:package.json"))["version"],
                         versions.DEVELOPMENT_VERSION)
        self.assertFalse(any("/pulls" in path for _, path in self.gitea.writes))
        branches = sorted(ref for ref in self.fixture.refs() if ref.startswith("refs/heads/"))
        self.assertEqual(branches, ["refs/heads/main", "refs/heads/release/v0.3.0", "refs/heads/release/v0.3.1",
                                    "refs/heads/release/v0.4.0"])

    def test_a_main_that_states_a_release_version_is_refused(self) -> None:
        versions.apply(self.fixture.seed, "0.3.0")
        git(self.fixture.seed, "commit", "--quiet", "-am", "Merge pull request 'Set 0.3.0' (#50) from x into main")
        git(self.fixture.seed, "push", "--quiet", str(self.fixture.origin), "main")
        self.fixture.passed(self.fixture.main())
        refused = self.phase(self.fixture.clone("refused"), "plan", ok=False)
        self.assertIn("main states '0.3.0' in package.json, not 0.0.0-development", refused.stderr)
        self.assertEqual(self.gitea.writes, [])

    def test_the_latest_release_is_read_from_published_releases_as_well_as_tags(self) -> None:
        # A published release the tags of this clone do not show is still a released version.
        self.gitea.add_release(tag_name="v0.3.0", name="Signage v0.3.0", draft=False)
        refused = self.phase(self.fixture.clone("refused"), "plan", ok=False, RELEASE_VERSION="0.2.1")
        self.assertIn("does not follow 0.3.0", refused.stderr)


class VersionTest(unittest.TestCase):
    def test_the_edit_changes_only_the_version_line(self) -> None:
        for path in versions.VERSION_FILES:
            text = (ROOT / path).read_text(encoding="utf-8")
            current = versions.stated_versions(lambda _: text)[path]
            replaced, before = versions.edited(path, text, "7.8.9")
            self.assertEqual(before, current)
            self.assertEqual(replaced.replace("7.8.9", current, 1), text)
            self.assertEqual(versions.stated_versions(lambda _: replaced)[path], "7.8.9")

    def test_main_states_one_version_everywhere(self) -> None:
        stated = versions.stated_versions(lambda path: (ROOT / path).read_text(encoding="utf-8"))
        self.assertEqual(len(set(stated.values())), 1, stated)
        # main's own value is the development version; a release commit's (CI's rerun at another
        # version, the release gate) is that release.
        value = next(iter(stated.values()))
        self.assertTrue(value == versions.DEVELOPMENT_VERSION or versions.parse(value) is not None, value)

    def test_a_file_stating_its_version_twice_is_refused(self) -> None:
        text = (ROOT / "src/shared/version.ts").read_text(encoding="utf-8")
        with self.assertRaises(versions.VersionError):
            versions.edited("src/shared/version.ts", text + text, "1.0.0")
        with self.assertRaises(versions.VersionError):
            versions.edited("README.md", "", "1.0.0")

    def test_the_next_version_is_the_next_patch_minor_or_major(self) -> None:
        self.assertEqual(versions.requested_version_problems("0.3.0", ["0.2.0", "0.1.5"]), [])
        self.assertEqual(versions.requested_version_problems("0.2.1", ["0.2.0"]), [])
        self.assertEqual(versions.requested_version_problems("1.0.0", ["0.2.0"]), [])
        self.assertEqual(versions.requested_version_problems("0.1.0", []), [])
        self.assertTrue(versions.requested_version_problems("0.2.0", ["0.2.0"]))
        self.assertTrue(versions.requested_version_problems("0.1.9", ["0.2.0"]))
        self.assertTrue(versions.requested_version_problems("0.4.0", ["0.2.0"]))
        self.assertTrue(versions.requested_version_problems("00.3.0", ["0.2.0"]))
        self.assertEqual(versions.highest(["0.10.0", "0.9.9", "v1.0.0", "junk"]), "0.10.0")


if __name__ == "__main__":
    unittest.main()
