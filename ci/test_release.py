#!/usr/bin/env python3
"""The release automation, end to end, offline: `ci/release.py` against a fake GitHub
(`ci/fake_github.py`) that serves the API, uploads, downloads and Git over HTTP, and enforces the
repository's rulesets, with the release App as the only actor that may create release branches and
tags. No real server, credential, or tag is touched.

Every phase runs as the workflow runs it (`python3 ci/release.py <phase>`, inputs in the environment),
from a clone of a repository holding Signage's real versioned files: `prepare`'s phases with a
read-only token, `record` and `finalize` with the release App's. The Module Package the gate would
build is stood in for by a bundle with the same six files and the same bound metadata (the real
package and its install into Ekklesia are proven by the workflow's own gate: docs/releasing.md).

    python3 -m unittest ci/test_release.py
"""

from __future__ import annotations

import base64
import gzip
import hashlib
import io
import json
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest
import unittest.mock
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
sys.path.insert(0, str(HERE))
import release_github  # noqa: E402
import release_version as versions  # noqa: E402
from fake_github import APP_ID, APP_TOKEN, READ_TOKEN, WRITE_TOKEN, FakeGitHub  # noqa: E402

RELEASE = HERE / "release.py"
TOKENS = (APP_TOKEN, READ_TOKEN, WRITE_TOKEN)
MAINTAINER = "jpeet1218"
CONTEXTS = ("lint", "typecheck", "test", "build", "package", "integration")
SEEDED = (*versions.VERSION_FILES, ".github/release-maintainers.txt")
# The jobs that hold the release App's token; `prepare`'s phases hold the read-only job token.
APP_PHASES = {"record", "finalize"}
# The jobs after `prepare`, which trust its artifact only at the release manifest's SHA-256.
SEALED_PHASES = {"record", "verify", "finalize"}
RELEASE_MANIFEST = "ekklesia-release-manifest.json"
ASSET_NAMES = sorted([
    "signage-0.3.0-linux-x64-glibc.tar.gz", "signage-0.3.0-linux-x64-glibc.tar.gz.sha256",
    "signage-0.3.0-linux-x64-glibc-corresponding-source.tar.gz",
    "signage-0.3.0-linux-x64-glibc-corresponding-source.tar.gz.sha256",
    "signage-0.3.0-linux-x64-glibc.redistribution.json", "signage-0.3.0-linux-x64-glibc.source-notice.txt",
])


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
# A repository like Signage's on the fake GitHub, a clone to run the release in, and the gate's bundle.
# ---------------------------------------------------------------------------------------------------


class Fixture:
    """GitHub's `Zayin/Signage`, whose main holds Signage's real versioned files at `0.0.0-development`
    (ADR 0010), with releases v0.1.5 and v0.2.0, each tagged on a release commit off main, as the
    workflow makes them: released versions exist only in tags and releases, never on main. The test's
    own pushes go through the file system and stand in for merges through main's queue."""

    def __init__(self, directory: Path, fake: FakeGitHub) -> None:
        self.directory = directory
        self.fake = fake
        self.origin = fake.bare
        self.seed = directory / "seed"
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
        self.merge("feat: the 0.2.0 work", 20, push=False)
        self.tag_release("0.2.0")
        self.merge("feat: adopt manifest 10", 34, push=False)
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

    def merge(self, title: str, number: int, push: bool = True) -> str:
        """A change, as GitHub's merge queue lands a pull request: its title in the body."""
        return self.add_change(f"Merge pull request #{number} from ZayinSoftware/change-{number}\n\n{title}", push)

    def add_change(self, message: str, push: bool = True) -> str:
        with (self.seed / "CHANGES.md").open("a", encoding="utf-8") as handle:
            handle.write(f"{message.splitlines()[-1]}\n")
        git(self.seed, "commit", "--quiet", "-am", message)
        if push:
            git(self.seed, "push", "--quiet", str(self.origin), "main")
        return git(self.seed, "rev-parse", "HEAD")

    def main(self) -> str:
        return git(self.origin, "rev-parse", "refs/heads/main")

    def refs(self) -> dict[str, str]:
        listed = git(self.origin, "for-each-ref", "--format=%(refname) %(objectname)")
        return dict(line.split(" ", 1) for line in listed.splitlines())

    def passed(self, sha: str, conclusion: str = "success", **run_fields) -> None:
        self.fake.passed(sha, conclusion, **run_fields)

    def clone(self, name: str, at: str | None = None) -> Path:
        checkout = self.directory / name
        if checkout.exists():
            shutil.rmtree(checkout)
        run("git", "clone", "--quiet", str(self.origin), str(checkout), cwd=self.directory)
        if at:
            git(checkout, "checkout", "--quiet", "--detach", at)
        return checkout

    def environment(self, checkout: Path, phase: str, **overrides: str) -> dict[str, str]:
        values = {
            **os.environ, **IDENTITY,
            "GITHUB_SERVER_URL": self.fake.origin("web"),
            "GITHUB_API_URL": self.fake.origin("api"),
            "RELEASE_UPLOADS_URL": self.fake.origin("uploads"),
            "GITHUB_REPOSITORY": "Zayin/Signage",
            "GITHUB_REF": "refs/heads/main",
            "GITHUB_SHA": git(checkout, "rev-parse", "HEAD"),
            "GITHUB_RUN_ID": "4242",
            "GITHUB_OUTPUT": str(checkout / "github-output.txt"),
            "RELEASE_TOKEN": APP_TOKEN if phase in APP_PHASES else READ_TOKEN,
            "RELEASE_APP_ID": str(APP_ID),
            "RELEASE_ACTOR": MAINTAINER,
            "RELEASE_TRIGGERING_ACTOR": MAINTAINER,
            "RELEASE_VERSION": "0.3.0",
            "RELEASE_TITLE": "",
            "RELEASE_NOTES": "",
            "RELEASE_PRERELEASE": "true",
            "RELEASE_DRY_RUN": "false",
            "RELEASE_SETTLE_ATTEMPTS": "2",
            "RELEASE_SETTLE_INTERVAL_MS": "0",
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
        self.fake = FakeGitHub(Path(self.temporary.name), contexts=CONTEXTS)
        self.addCleanup(self.fake.close)
        self.fixture = Fixture(Path(self.temporary.name), self.fake)
        self.outputs: list[str] = []
        # What `prepare` reported for each later job's checkout: the sealed release manifest's SHA-256,
        # which the workflow hands to `record` and `finalize` as a job output.
        self.sealed: dict[Path, str] = {}

    # The workflow, phase by phase. `prepare` runs in one checkout; `record` and `finalize` in a fresh
    # one, receiving only the artifact directory, as the jobs do.

    def phase(self, checkout: Path, name: str, *args: str, ok: bool = True, **env: str) -> subprocess.CompletedProcess:
        if name in SEALED_PHASES:
            env = {"RELEASE_MANIFEST_SHA256": self.sealed.get(checkout, ""), **env}
        result = run(sys.executable, str(RELEASE), name, *args, cwd=checkout,
                     env=self.fixture.environment(checkout, name, **env), check=False)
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

    def handed_on(self, prepared: Path, name: str = "publish") -> Path:
        """A fresh checkout of main holding only what `prepare` handed on, as a later job has."""
        checkout = self.fixture.clone(name)
        shutil.copytree(prepared / "build/release-prepared", checkout / "build/release-prepared")
        self.sealed[checkout] = self.output(prepared, "release_manifest_sha256")
        return checkout

    @staticmethod
    def output(checkout: Path, key: str) -> str:
        """The last value a phase reported for `key`, as the workflow's step outputs keep it."""
        path = checkout / "github-output.txt"
        lines = path.read_text().splitlines() if path.is_file() else []
        values = [line.split("=", 1)[1] for line in lines if line.startswith(f"{key}=")]
        return values[-1] if values else ""

    def published_file(self, tag: str, name: str) -> bytes:
        release = self.release_for(tag)
        return next(self.fake.assets[identifier]["data"] for identifier in release["assets"]
                    if self.fake.assets[identifier]["name"] == name)

    def publish(self, prepared: Path, *, finalize: bool = True, **env: str) -> Path:
        checkout = self.handed_on(prepared)
        self.phase(checkout, "record", **env)
        if finalize:
            self.verify(prepared, checkout, **env)
            self.phase(checkout, "finalize", **env)
        return checkout

    def verify(self, prepared: Path, recorded: Path, *, ok: bool = True, **env: str) -> subprocess.CompletedProcess:
        """`verify`, in its own fresh checkout with what `prepare` and `record` handed on."""
        checkout = self.handed_on(prepared, "verify")
        shutil.copytree(recorded / "build/release-recorded", checkout / "build/release-recorded")
        return self.phase(checkout, "verify", ok=ok, **env)

    def release(self, version: str = "0.3.0", **env: str) -> dict:
        prepared, committed = self.prepare(version, **env)
        self.publish(prepared, RELEASE_VERSION=version)
        return committed

    def release_for(self, tag: str) -> dict:
        return self.fake.release_for(tag)

    def api_writes(self) -> list[tuple[str, str, str]]:
        return [write for write in self.fake.writes if write[1] != "PUSH"]

    def tearDown(self) -> None:
        for output in self.outputs:
            for token in TOKENS:
                self.assertNotIn(token, output, "a credential reached the output")

    # -----------------------------------------------------------------------------------------------

    def test_releases_0_3_0_while_main_still_states_the_development_version(self) -> None:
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
        # The range main declares: a newer Signage never widens it by itself.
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

        # Branch, tag, and release, all at the release commit, with the six assets. Published,
        # immutable, a pre-release, and not GitHub's latest release.
        refs = self.fixture.refs()
        self.assertEqual(refs["refs/heads/release/v0.3.0"], commit)
        self.assertEqual(refs["refs/tags/v0.3.0"], commit)
        release = self.release_for("v0.3.0")
        self.assertFalse(release["draft"])
        self.assertTrue(release["immutable"])
        self.assertTrue(release["prerelease"])
        self.assertIsNone(self.fake.latest)
        self.assertEqual(release["target_commitish"], commit)
        self.assertEqual(release["name"], "Signage v0.3.0")
        self.assertIn("feat: adopt manifest 10 (#34)", release["body"])
        self.assertNotIn("Merge pull request", release["body"])
        self.assertEqual(sorted(self.fake.asset_names(release)), sorted([*ASSET_NAMES, RELEASE_MANIFEST]))

        # Only the release App wrote: the draft, the assets, both refs and the publication. Each
        # published file was read back as anyone would, and storage never saw a credential.
        self.assertEqual({who for who, _, _ in self.fake.writes}, {"app"})
        self.assertEqual(len([write for write in self.fake.writes if write[1] == "PUSH"]), 2)
        downloads = [request for request in self.fake.requests if request[0] == "downloads"]
        self.assertGreaterEqual(len(downloads), len(ASSET_NAMES))
        self.assertEqual({authorization for *_, authorization in downloads}, {None})
        web_downloads = [request for request in self.fake.requests if request[0] == "web" and "/releases/download/" in request[2]]
        self.assertEqual({authorization for *_, authorization in web_downloads}, {None})
        # The API was sent a bearer token only, and only to the API and upload hosts.
        api = {authorization for server, *_, authorization in self.fake.requests if server in ("api", "uploads")}
        self.assertLessEqual(api, {f"Bearer {APP_TOKEN}", f"Bearer {READ_TOKEN}", None})

    def test_later_versions_follow_the_highest_release_not_main(self) -> None:
        self.release("0.3.0")
        # main still states 0.0.0-development; the next release follows 0.3.0, the highest release tag.
        self.fixture.passed(self.fixture.merge("fix: something after 0.3.0", 40))
        refused = self.phase(self.fixture.clone("refused"), "plan", ok=False, RELEASE_VERSION="0.2.1")
        self.assertIn("does not follow 0.3.0", refused.stderr)
        committed = self.release("0.3.1")
        self.assertEqual(self.fixture.refs()["refs/tags/v0.3.1"], committed["commit"])
        self.assertEqual(json.loads(git(self.fixture.origin, "show", "v0.3.1:package.json"))["version"], "0.3.1")
        self.fixture.passed(self.fixture.merge("feat: a minor", 41))
        self.release("0.4.0")
        self.fixture.passed(self.fixture.merge("feat: a major", 42))
        self.release("1.0.0", RELEASE_PRERELEASE="false")
        self.assertFalse(self.release_for("v1.0.0")["prerelease"])
        # A release, not a pre-release, becomes GitHub's latest release.
        self.assertEqual(self.fake.latest, self.release_for("v1.0.0")["id"])
        # Generated notes cover only what came since the previous release.
        body = self.release_for("v1.0.0")["body"]
        self.assertIn("feat: a major (#42)", body)
        self.assertNotIn("feat: a minor", body)
        self.assertEqual(json.loads(git(self.fixture.origin, "show", "main:package.json"))["version"], versions.DEVELOPMENT_VERSION)

    def test_a_dry_run_validates_and_builds_but_changes_nothing(self) -> None:
        before = self.fixture.refs()
        prepared, committed = self.prepare("0.3.0", RELEASE_DRY_RUN="true")
        self.assertIn("mode=dry-run", (prepared / "github-output.txt").read_text())
        self.assertTrue((prepared / "build/release-prepared/release-state.json").is_file())
        self.assertTrue((prepared / "build/release-prepared/release.bundle").is_file())
        self.assertEqual(self.fixture.refs(), before)
        self.assertEqual(self.fake.writes, [])
        self.assertEqual(self.fake.releases, {})
        # The release commit exists only in the run's own checkout and bundle.
        self.assertNotEqual(run("git", "cat-file", "-e", committed["commit"], cwd=self.fixture.origin, check=False).returncode, 0)
        # A dry run may be rehearsed on another branch, where an actual release is refused.
        feature = self.fixture.clone("feature")
        self.phase(feature, "plan", RELEASE_DRY_RUN="true", GITHUB_REF="refs/heads/feature")
        refused = self.phase(feature, "plan", ok=False, GITHUB_REF="refs/heads/feature")
        self.assertIn("runs only on main", refused.stderr)
        self.assertEqual(self.fake.writes, [])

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
        self.assertEqual(self.fake.writes, [])

    def test_a_tag_and_release_made_by_hand_are_refused_not_adopted(self) -> None:
        # A published release, and its tag at main, whose files state no release.
        main = self.fixture.main()
        git(self.fixture.origin, "tag", "v0.3.0", main)
        self.fake.add_release("v0.3.0", name="Signage v0.3.0 by hand", draft=False)
        before = self.fixture.refs()
        refused = self.phase(self.fixture.clone("refused"), "plan", ok=False)
        self.assertIn("Tag v0.3.0 already exists and no release/v0.3.0 branch records it", refused.stderr)
        self.assertIn("A tag or release made by hand", refused.stderr)
        self.assertEqual(self.fixture.refs(), before)
        self.assertEqual(self.fake.writes, [])

        # The documented recovery: the maintainer removes both, keeping the notes as a draft. The
        # workflow then releases 0.3.0 with those notes, at a commit that states 0.3.0. `prepare`
        # cannot see the draft; `record` finds it with the App's token and keeps its notes.
        del self.fake.releases[self.release_for("v0.3.0")["id"]]
        git(self.fixture.origin, "tag", "-d", "v0.3.0")
        hand = self.fake.add_release("v0.3.0", name="Signage v0.3.0 by hand", body="Notes written by hand.")
        committed = self.release("0.3.0")
        self.assertEqual(self.fixture.refs()["refs/tags/v0.3.0"], committed["commit"])
        release = self.release_for("v0.3.0")
        self.assertEqual(release["id"], hand["id"])
        self.assertEqual(release["body"], "Notes written by hand.")
        self.assertEqual(release["name"], "Signage v0.3.0 by hand")
        self.assertEqual(len(self.fake.releases), 1)

    def test_only_listed_maintainers_on_a_passed_main_tip_may_release(self) -> None:
        checkout = self.fixture.clone("refused")
        refused = self.phase(checkout, "plan", ok=False, RELEASE_ACTOR="someone-else")
        self.assertIn('"someone-else" is not listed in .github/release-maintainers.txt', refused.stderr)
        # A writer who re-runs a maintainer's run is refused too.
        refused = self.phase(checkout, "plan", ok=False, RELEASE_TRIGGERING_ACTOR="a-writer")
        self.assertIn('triggered by "a-writer", who is not listed', refused.stderr)
        refused = self.phase(checkout, "actors", ok=False, RELEASE_TRIGGERING_ACTOR="a-writer")
        self.assertIn('triggered by "a-writer", who is not listed', refused.stderr)
        refused = self.phase(checkout, "actors", ok=False, RELEASE_TRIGGERING_ACTOR="")
        self.assertIn("triggered this attempt is unknown", refused.stderr)
        self.phase(checkout, "actors")

        self.fixture.passed(self.fixture.main(), "failure")
        refused = self.phase(checkout, "plan", ok=False)
        self.assertIn("CI has not passed", refused.stderr)

        # main moved after the run started: release main's current tip, never an older checkout.
        self.fixture.passed(self.fixture.merge("feat: landed meanwhile", 50))
        refused = self.phase(checkout, "plan", ok=False)
        self.assertIn("Run the release again so it releases main's current tip", refused.stderr)
        self.assertEqual(self.fake.writes, [])

    def test_a_writer_re_running_record_or_finalize_is_refused_before_anything_is_written(self) -> None:
        prepared, _ = self.prepare("0.3.0")
        publish = self.handed_on(prepared)
        for phase in ("record", "finalize"):
            refused = self.phase(publish, phase, ok=False, RELEASE_TRIGGERING_ACTOR="a-writer")
            self.assertIn('triggered by "a-writer", who is not listed', refused.stderr)
        self.assertEqual(self.fake.writes, [])
        self.assertNotIn("refs/heads/release/v0.3.0", self.fixture.refs())

    def test_ci_counts_only_the_github_actions_runs_of_ci_yml(self) -> None:
        main = self.fixture.merge("feat: checked elsewhere", 60)
        checkout = self.fixture.clone("refused")
        cases = {
            "another app's checks of the same names": {"app": 99},
            "another workflow's run": {"path": ".github/workflows/other.yml"},
            "a pull request run, not main's push run": {"event": "pull_request", "branch": "change-60"},
            "a run still in progress": {"status": "in_progress"},
        }
        for case, fields in cases.items():
            with self.subTest(case=case):
                self.fixture.passed(main, **fields)
                refused = self.phase(checkout, "plan", ok=False)
                self.assertIn(f"CI has not passed on {main[:8]}", refused.stderr)
        self.fixture.passed(main)
        planned = self.phase(checkout, "plan")
        self.assertIn(f"CI passed: main's push run on {main[:8]}.", planned.stdout)
        record = json.loads((checkout / "build/release-prepared/release-plan.json").read_text())["ciRecord"]
        self.assertEqual(record["kind"], "push")
        self.assertEqual(sorted(check["name"] for check in record["checks"]), sorted(CONTEXTS))
        self.assertEqual(self.fake.writes, [])

    def test_a_merged_pull_requests_own_run_counts_for_identical_files(self) -> None:
        # The merge commit's files are exactly the pull request's head's, which CI ran.
        head = self.fixture.main()
        git(self.fixture.seed, "commit", "--quiet", "--allow-empty", "-m", "Merge pull request #61 from ZayinSoftware/x\n\nfeat: same files")
        git(self.fixture.seed, "push", "--quiet", str(self.fixture.origin), "main")
        merged = self.fixture.main()
        self.fake.pulls[merged] = [{"number": 61, "merged_at": "2026-12-08T00:00:00Z", "merge_commit_sha": merged,
                                    "base": {"ref": "main"}, "head": {"sha": head}}]
        self.fixture.passed(head, event="pull_request", branch="x")
        planned = self.phase(self.fixture.clone("prepare"), "plan")
        self.assertIn(f"pull request #61's own run on {head[:8]}", planned.stdout)
        # A failed push run on the same files is never overridden.
        self.fixture.passed(merged, "failure")
        refused = self.phase(self.fixture.clone("refused"), "plan", ok=False)
        self.assertIn("CI has not passed", refused.stderr)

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
        # With nothing sealed, the later jobs have nothing to record.
        publish = self.handed_on(checkout)
        self.phase(publish, "record", ok=False)
        self.phase(publish, "finalize", ok=False)
        self.assertEqual(self.fake.writes, [])
        self.assertNotIn("refs/heads/release/v0.3.0", self.fixture.refs())

    def test_an_artifact_changed_after_the_gate_is_refused(self) -> None:
        prepared, _ = self.prepare("0.3.0")
        asset = next((prepared / "build/release-prepared/assets").glob("*.tar.gz"))
        asset.write_bytes(asset.read_bytes() + b"tampered")
        refused = self.phase(self.handed_on(prepared), "record", ok=False)
        self.assertIn("is not the file the gate sealed", refused.stderr)
        self.assertEqual(self.fake.writes, [])

    def test_an_interrupted_release_finishes_when_run_again(self) -> None:
        # Interrupted after `record`: the branch, the tag and a draft with half its assets exist.
        prepared, first = self.prepare("0.3.0")
        self.publish(prepared, finalize=False)
        draft = self.release_for("v0.3.0")
        self.assertTrue(draft["draft"])
        self.assertEqual(self.fixture.refs()["refs/tags/v0.3.0"], first["commit"])
        for name in self.fake.asset_names(draft)[3:]:
            self.fake.drop_asset(draft, name)

        # main moved on meanwhile; the rerun still finishes the recorded commit, not a new one.
        self.fixture.passed(self.fixture.merge("feat: landed meanwhile", 70))
        uploads = len([write for write in self.fake.writes if write[2].endswith(tuple(ASSET_NAMES)) or "/assets?name=" in write[2]])
        second, committed = self.prepare("0.3.0")
        self.assertEqual(json.loads((second / "build/release-prepared/release-plan.json").read_text())["mode"], "resume")
        self.assertEqual(committed["commit"], first["commit"])
        self.assertFalse(committed["created"])
        self.publish(second)
        # Three of the six files and the release manifest were missing; nothing present was uploaded again.
        self.assertEqual(len([write for write in self.fake.writes if "/assets?name=" in write[2]]) - uploads, 4)
        self.assertEqual(self.fixture.refs()["refs/tags/v0.3.0"], first["commit"])
        self.assertFalse(self.release_for("v0.3.0")["draft"])
        self.assertEqual(len(self.fake.releases), 1)

        # Once released, it is never released again.
        refused = self.phase(self.fixture.clone("again"), "plan", ok=False)
        self.assertIn("already released", refused.stderr)

    def test_interrupted_between_the_branch_and_the_tag_finishes(self) -> None:
        prepared, committed = self.prepare("0.3.0")
        self.publish(prepared, finalize=False)
        self.fake.git("update-ref", "-d", "refs/tags/v0.3.0")  # the branch pushed, then the run died
        again, resumed = self.prepare("0.3.0")
        self.assertEqual(resumed["commit"], committed["commit"])
        # `finalize` alone never makes a missing tag: only `record` does.
        refused = self.phase(self.handed_on(again), "finalize", ok=False)
        self.assertIn("refs/tags/v0.3.0 does not exist", refused.stderr)
        self.publish(again)
        self.assertEqual(self.fixture.refs()["refs/tags/v0.3.0"], committed["commit"])
        self.assertFalse(self.release_for("v0.3.0")["draft"])

    def test_an_asset_with_other_bytes_is_never_replaced(self) -> None:
        prepared, _ = self.prepare("0.3.0")
        self.publish(prepared, finalize=False)
        draft = self.release_for("v0.3.0")
        name = self.fake.asset_names(draft)[0]
        self.fake.drop_asset(draft, name)
        self.fake.put_asset(draft, name, b"other bytes")
        again, _ = self.prepare("0.3.0")
        publish = self.handed_on(again)
        refused = self.phase(publish, "record", ok=False)
        self.assertIn("It is not replaced", refused.stderr)
        refused = self.phase(publish, "finalize", ok=False)
        self.assertIn("It is not replaced", refused.stderr)
        self.assertTrue(self.release_for("v0.3.0")["draft"])
        # The documented recovery: delete that file from the draft, and run again.
        self.fake.drop_asset(draft, name)
        self.publish(again)
        self.assertFalse(self.release_for("v0.3.0")["draft"])

    def test_a_file_nobody_built_on_the_draft_stops_the_release(self) -> None:
        prepared, _ = self.prepare("0.3.0")
        self.publish(prepared, finalize=False)
        draft = self.release_for("v0.3.0")
        self.fake.put_asset(draft, "extra.txt", b"not built here")
        refused = self.phase(self.handed_on(prepared), "finalize", ok=False)
        self.assertIn("files this release did not build: ['extra.txt']", refused.stderr)
        self.assertTrue(self.release_for("v0.3.0")["draft"])

    def test_a_file_attached_while_the_run_uploads_is_never_published(self) -> None:
        # Someone with Write attaches a file to the draft while the run is uploading: the inventory
        # read before the uploads did not hold it, the one after them does, and nothing is published.
        def attach_meanwhile(server: str, method: str, path: str) -> None:
            if server == "uploads" and method == "POST":
                draft = self.release_for("v0.3.0")
                if "extra.txt" not in self.fake.asset_names(draft):
                    self.fake.put_asset(draft, "extra.txt", b"attached meanwhile")
            return None

        prepared, _ = self.prepare("0.3.0")
        self.fake.intercept = attach_meanwhile
        refused = self.phase(self.handed_on(prepared), "record", ok=False)
        self.assertIn("files this release did not build: ['extra.txt']", refused.stderr)
        self.fake.intercept = None
        draft = self.release_for("v0.3.0")
        self.assertTrue(draft["draft"])

        # The same in `finalize`, which uploads what the draft lacks just before it publishes.
        self.fake.drop_asset(draft, "extra.txt")
        self.publish(prepared, finalize=False)
        self.fake.drop_asset(draft, self.fake.asset_names(draft)[0])
        self.fake.intercept = attach_meanwhile
        refused = self.phase(self.handed_on(prepared), "finalize", ok=False)
        self.assertIn("files this release did not build: ['extra.txt']", refused.stderr)
        self.fake.intercept = None
        self.assertTrue(self.release_for("v0.3.0")["draft"])
        self.assertFalse(self.release_for("v0.3.0")["immutable"])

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
        self.assertEqual(self.fake.writes, [])

    def test_a_release_published_by_hand_meanwhile_is_never_written_to(self) -> None:
        prepared, _ = self.prepare("0.3.0")
        self.fake.add_release("v0.3.0", name="by hand", draft=False)
        refused = self.phase(self.handed_on(prepared), "record", ok=False)
        self.assertIn("A published release for v0.3.0 already exists", refused.stderr)
        self.assertEqual(self.fake.writes, [])
        self.assertNotIn("refs/heads/release/v0.3.0", self.fixture.refs())

    def test_a_main_that_moved_since_prepare_is_released_again_not_recorded(self) -> None:
        prepared, _ = self.prepare("0.3.0")
        self.fixture.passed(self.fixture.merge("feat: landed while the run waited for approval", 80))
        refused = self.phase(self.handed_on(prepared), "record", ok=False)
        self.assertIn("main has moved to", refused.stderr)
        self.assertEqual(self.fake.writes, [])

    # The release manifest (ADR 0016 decision 6), which installers read and the authorization signs.

    def test_the_release_manifest_states_what_was_released(self) -> None:
        main = self.fixture.main()
        prepared, committed = self.prepare("0.3.0")
        sealed = (prepared / "build/release-prepared/assets" / RELEASE_MANIFEST).read_bytes()
        self.assertEqual(self.output(prepared, "release_manifest_sha256"), hashlib.sha256(sealed).hexdigest())
        self.publish(prepared)

        # The release carries exactly the sealed bytes, as Ekklesia's verifier will download them.
        self.assertEqual(self.published_file("v0.3.0", RELEASE_MANIFEST), sealed)
        manifest = json.loads(sealed)
        published = {name: hashlib.sha256(self.published_file("v0.3.0", name)).hexdigest() for name in ASSET_NAMES}
        # Every field Ekklesia's `parseReleaseManifest` requires, and what each must say.
        self.assertEqual({key: manifest[key] for key in (
            "releaseManifest", "repository", "version", "tag", "branch", "prerelease", "commit", "base",
            "workflowRun", "packages")}, {
            "releaseManifest": 1, "repository": "Zayin/Signage", "version": "0.3.0", "tag": "v0.3.0",
            "branch": "release/v0.3.0", "prerelease": True, "commit": committed["commit"], "base": main,
            "workflowRun": "4242", "packages": []})
        self.assertEqual({asset["name"]: asset["sha256"] for asset in manifest["assets"]}, published)
        self.assertEqual(sorted(asset["name"] for asset in manifest["assets"]), ASSET_NAMES)
        # What was found about main: its rules, and the CI run that passed on the base commit.
        self.assertEqual([rule["type"] for rule in manifest["main"]["rules"]], ["required_status_checks"])
        self.assertEqual(sorted(check["context"] for check in manifest["main"]["rules"][0]["parameters"]["required_status_checks"]),
                         sorted(CONTEXTS))
        self.assertEqual((manifest["main"]["ci"]["kind"], manifest["main"]["ci"]["commit"]), ("push", main))

    def test_the_published_classification_is_the_release_manifests(self) -> None:
        prepared, _ = self.prepare("0.3.0")
        self.publish(prepared, finalize=False)
        # Someone marks the draft a full release on GitHub. The manifest says pre-release, so it is one.
        self.release_for("v0.3.0")["prerelease"] = False
        self.phase(self.handed_on(prepared), "finalize")
        release = self.release_for("v0.3.0")
        self.assertTrue(release["prerelease"])
        self.assertIsNone(self.fake.latest)

    def test_a_new_run_renews_an_earlier_runs_manifest_only_for_the_same_release(self) -> None:
        first, _ = self.prepare("0.3.0")
        self.publish(first, finalize=False)
        earlier = self.published_file("v0.3.0", RELEASE_MANIFEST)

        # Run again as a full release: another release of v0.3.0, refused before anything is written.
        writes = len(self.fake.writes)
        other, _ = self.prepare("0.3.0", RELEASE_PRERELEASE="false", GITHUB_RUN_ID="4300")
        refused = self.phase(self.handed_on(other), "record", ok=False, GITHUB_RUN_ID="4300")
        self.assertIn(f"holds the {RELEASE_MANIFEST} of another release of v0.3.0 (it is a pre-release, and this run's is not)",
                      refused.stderr)
        self.assertEqual(len(self.fake.writes), writes)
        self.assertEqual(self.published_file("v0.3.0", RELEASE_MANIFEST), earlier)
        self.assertTrue(self.release_for("v0.3.0")["prerelease"])

        # Run again as the same release: its own manifest, naming its own run, replaces the earlier one.
        again, _ = self.prepare("0.3.0", GITHUB_RUN_ID="4343")
        self.publish(again, GITHUB_RUN_ID="4343")
        release = self.release_for("v0.3.0")
        self.assertFalse(release["draft"])
        self.assertEqual(self.fake.asset_names(release).count(RELEASE_MANIFEST), 1)
        renewed = json.loads(self.published_file("v0.3.0", RELEASE_MANIFEST))
        self.assertEqual(renewed["workflowRun"], "4343")
        self.assertEqual({key: value for key, value in renewed.items() if key not in ("workflowRun", "main")},
                         {key: value for key, value in json.loads(earlier).items() if key not in ("workflowRun", "main")})
        # Only the manifest was replaced; the six files were never uploaded again.
        deleted = [write for write in self.fake.writes if write[1] == "DELETE"]
        self.assertEqual(len(deleted), 1)
        self.assertIn("/releases/assets/", deleted[0][2])

    def test_record_and_finalize_trust_only_the_manifest_prepare_sealed(self) -> None:
        prepared, _ = self.prepare("0.3.0")
        sealed = self.output(prepared, "release_manifest_sha256")
        cases = {}

        def missing(checkout: Path) -> dict[str, str]:
            return {"RELEASE_MANIFEST_SHA256": ""}
        cases["no SHA-256 handed on"] = (missing, "was not handed on")

        def rewritten(checkout: Path) -> dict[str, str]:
            # A consistent artifact, manifest and state alike, that `prepare` did not seal.
            out = checkout / "build/release-prepared"
            path = out / "assets" / RELEASE_MANIFEST
            manifest = json.loads(path.read_bytes())
            data = (json.dumps({**manifest, "prerelease": False}, indent=2, sort_keys=True) + "\n").encode()
            path.write_bytes(data)
            state = json.loads((out / "release-state.json").read_text())
            state["prerelease"] = False
            state["releaseManifest"]["sha256"] = hashlib.sha256(data).hexdigest()
            state["releaseManifest"]["size"] = len(data)
            (out / "release-state.json").write_text(json.dumps(state))
            return {}
        cases["a manifest prepare did not seal"] = (rewritten, "is not the one `prepare` sealed")

        def substituted(checkout: Path) -> dict[str, str]:
            # The sealed bytes under another name, which the state names, and other bytes under the
            # manifest's own name: the bytes checked must be the bytes read.
            out = checkout / "build/release-prepared"
            path = out / "assets" / RELEASE_MANIFEST
            (out / "assets" / "sealed-copy.json").write_bytes(path.read_bytes())
            manifest = json.loads(path.read_bytes())
            path.write_bytes((json.dumps({**manifest, "workflowRun": "9999"}, indent=2, sort_keys=True) + "\n").encode())
            state = json.loads((out / "release-state.json").read_text())
            state["releaseManifest"]["name"] = "sealed-copy.json"
            (out / "release-state.json").write_text(json.dumps(state))
            return {}
        cases["the sealed manifest under another name"] = (substituted, f"names another release manifest than {RELEASE_MANIFEST}")

        def altered(checkout: Path) -> dict[str, str]:
            # Other bytes under the manifest's name, the state unchanged.
            path = checkout / "build/release-prepared/assets" / RELEASE_MANIFEST
            manifest = json.loads(path.read_bytes())
            path.write_bytes((json.dumps({**manifest, "workflowRun": "9999"}, indent=2, sort_keys=True) + "\n").encode())
            return {}
        cases["an altered manifest"] = (altered, f"{RELEASE_MANIFEST} in the artifact is not the file the gate sealed")

        def contradicted(checkout: Path) -> dict[str, str]:
            out = checkout / "build/release-prepared"
            state = json.loads((out / "release-state.json").read_text())
            state["prerelease"] = False
            (out / "release-state.json").write_text(json.dumps(state))
            return {}
        cases["a state the manifest does not describe"] = (contradicted, "does not describe the release that was handed on: prerelease")

        for case, (change, reason) in cases.items():
            for phase in ("record", "finalize"):
                with self.subTest(case=case, phase=phase):
                    checkout = self.handed_on(prepared, f"{phase}-{len(self.outputs)}")
                    self.assertEqual(self.sealed[checkout], sealed)
                    refused = self.phase(checkout, phase, ok=False, **change(checkout))
                    self.assertIn(reason, refused.stderr)
        self.assertEqual(self.fake.writes, [])

    def test_a_plan_without_ci_evidence_seals_no_release_manifest(self) -> None:
        checkout = self.fixture.clone("prepare")
        self.phase(checkout, "plan")
        self.phase(checkout, "commit")
        plan_file = checkout / "build/release-prepared/release-plan.json"
        planned = json.loads(plan_file.read_text())
        plan_file.write_text(json.dumps({**planned, "ciRecord": None}))
        committed = json.loads((checkout / "build/release-prepared/commit.json").read_text())
        git(checkout, "checkout", "--quiet", "--detach", committed["commit"])
        assets = gate_bundle(checkout, checkout.parent / "gate-assets", "0.3.0", committed["commit"])
        refused = self.phase(checkout, "seal", str(assets), ok=False)
        self.assertIn("no CI evidence for the base commit, so no release manifest is made", refused.stderr)
        self.assertFalse((checkout / "build/release-prepared/release-state.json").exists())

    # verify (ADR 0017): read-only, it checks the draft through what `record` read back.

    def test_verify_checks_the_draft_as_record_read_it_back_with_a_read_only_token(self) -> None:
        prepared, committed = self.prepare("0.3.0")
        recorded = self.publish(prepared, finalize=False)
        handed = json.loads((recorded / "build/release-recorded/release-recorded.json").read_text())
        self.assertEqual(sorted(entry["name"] for entry in handed["files"]), sorted([*ASSET_NAMES, RELEASE_MANIFEST]))
        draft = self.release_for("v0.3.0")
        for entry in handed["files"]:
            self.assertEqual((recorded / "build/release-recorded/files" / entry["name"]).read_bytes(),
                             self.published_file("v0.3.0", entry["name"]))
            self.assertEqual(entry["listedDigest"], f"sha256:{entry['sha256']}")
        self.assertEqual(handed["draftId"], draft["id"])

        writes, requests = len(self.fake.writes), len(self.fake.requests)
        self.verify(prepared, recorded)
        # Nothing written, and no credential but the job's read-only token.
        self.assertEqual(len(self.fake.writes), writes)
        sent = {authorization for server, *_, authorization in self.fake.requests[requests:]}
        git_basic = "Basic " + base64.b64encode(f"x-access-token:{READ_TOKEN}".encode()).decode()
        self.assertLessEqual(sent, {f"Bearer {READ_TOKEN}", git_basic, None})

        # A file changed on the draft after `verify` is never published: `finalize` checks again.
        name = ASSET_NAMES[0]
        self.fake.drop_asset(draft, name)
        self.fake.put_asset(draft, name, b"changed after verify")
        refused = self.phase(self.handed_on(prepared), "finalize", ok=False)
        self.assertIn(f"{name} on the release has other bytes than the artifact", refused.stderr)
        self.assertTrue(self.release_for("v0.3.0")["draft"])

    def test_verify_refuses_a_file_github_lists_without_a_digest(self) -> None:
        # GitHub's listed digest is the manifest's for every file (ADR 0017 decision 3): one GitHub
        # lists no digest for is not proven by GitHub's record, however its bytes read back.
        prepared, _ = self.prepare("0.3.0")
        self.fake.undigested = {ASSET_NAMES[0]}
        recorded = self.publish(prepared, finalize=False)
        refused = self.verify(prepared, recorded, ok=False)
        self.assertIn(f"GitHub lists no digest for {ASSET_NAMES[0]} on the draft", refused.stderr)
        self.assertTrue(self.release_for("v0.3.0")["draft"])

    def test_a_file_attached_while_record_reads_the_draft_back_is_never_handed_on(self) -> None:
        # The inventory is read again after the read-back: a file attached while `record` downloads the
        # draft's files stops the run, and nothing is handed on to `verify`.
        def attach_meanwhile(server: str, method: str, path: str) -> None:
            if server == "api" and method == "GET" and "/releases/assets/" in path:
                draft = self.release_for("v0.3.0")
                if "extra.txt" not in self.fake.asset_names(draft):
                    self.fake.put_asset(draft, "extra.txt", b"attached meanwhile")
            return None

        prepared, _ = self.prepare("0.3.0")
        self.fake.intercept = attach_meanwhile
        publish = self.handed_on(prepared)
        refused = self.phase(publish, "record", ok=False)
        self.fake.intercept = None
        self.assertIn("The draft's files changed while they were read back", refused.stderr)
        self.assertIn("extra.txt", refused.stderr)
        self.assertFalse((publish / "build/release-recorded/release-recorded.json").exists())
        self.assertTrue(self.release_for("v0.3.0")["draft"])
        # Run again, it is refused before anything is uploaded.
        refused = self.phase(publish, "record", ok=False)
        self.assertIn("files this release did not build: ['extra.txt']", refused.stderr)

    def test_verify_refuses_a_read_back_or_a_repository_that_disagrees(self) -> None:
        prepared, committed = self.prepare("0.3.0")
        recorded = self.publish(prepared, finalize=False)
        main = self.fixture.main()
        files = Path("build/release-recorded/files")
        listing = Path("build/release-recorded/release-recorded.json")

        def edit_listing(checkout: Path, change) -> None:
            handed = json.loads((checkout / listing).read_text())
            change(handed)
            (checkout / listing).write_text(json.dumps(handed))

        def set_digest(handed: dict) -> None:
            handed["files"][0]["listedDigest"] = "sha256:" + "0" * 64

        def unlist(handed: dict) -> None:
            handed["files"] = handed["files"][1:]

        def no_digest(handed: dict) -> None:
            handed["files"][0]["listedDigest"] = None

        def no_digest_key(handed: dict) -> None:
            del handed["files"][0]["listedDigest"]

        cases = {
            "other bytes": (lambda c: (c / files / ASSET_NAMES[0]).write_bytes(b"other"), None,
                            "has other bytes than the release manifest names"),
            "a file missing": (lambda c: (c / files / ASSET_NAMES[1]).unlink(), None,
                               "was not read back from the draft exactly once"),
            "a file listed but not read back": (lambda c: edit_listing(c, unlist), None,
                                                "was not read back from the draft exactly once"),
            "an extra file": (lambda c: (c / files / "extra.txt").write_bytes(b"x"), None,
                              "does not name: ['extra.txt']"),
            "another listed digest": (lambda c: edit_listing(c, set_digest), None, "GitHub lists another digest"),
            "no listed digest": (lambda c: edit_listing(c, no_digest), None, "GitHub lists no digest"),
            "a listing without its digest": (lambda c: edit_listing(c, no_digest_key), None, "GitHub lists no digest"),
            "no read-back": (lambda c: shutil.rmtree(c / "build/release-recorded"), None, "handed on no read-back"),
            "no sealed digest": (lambda c: None, {"RELEASE_MANIFEST_SHA256": ""}, "was not handed on"),
        }
        for case, (change, env, reason) in cases.items():
            with self.subTest(case=case):
                checkout = self.handed_on(prepared, "verify")
                shutil.copytree(recorded / "build/release-recorded", checkout / "build/release-recorded")
                change(checkout)
                refused = self.phase(checkout, "verify", ok=False, **(env or {}))
                self.assertIn(reason, refused.stderr)

        # What verify proves for itself: the tag and the branch are the release commit.
        for ref, reason in (("refs/tags/v0.3.0", "refs/tags/v0.3.0 is absent"),
                            ("refs/heads/release/v0.3.0", f"refs/heads/release/v0.3.0 is {main[:8]}")):
            with self.subTest(ref=ref):
                if ref.startswith("refs/tags/"):
                    self.fake.git("update-ref", "-d", ref)
                else:
                    self.fake.git("update-ref", ref, main)
                refused = self.verify(prepared, recorded, ok=False)
                self.assertIn(f"{reason}", refused.stderr)
                self.fake.git("update-ref", ref, committed["commit"])
        self.verify(prepared, recorded)
        self.assertTrue(self.release_for("v0.3.0")["draft"])

    def test_verify_checks_the_package_itself_not_only_prepares_word(self) -> None:
        # As if `prepare` had sealed, and `record` attached, a package of another commit: every digest
        # agrees, so only verify's own look at the package can find it.
        prepared, _ = self.prepare("0.3.0")
        recorded = self.publish(prepared, finalize=False)
        checkout = self.handed_on(prepared, "verify")
        shutil.copytree(recorded / "build/release-recorded", checkout / "build/release-recorded")
        out, files = checkout / "build/release-prepared", checkout / "build/release-recorded/files"
        forged = gate_bundle(checkout, checkout.parent / "forged", "0.3.0", "b" * 40)
        state = json.loads((out / "release-state.json").read_text())
        manifest = json.loads((out / "assets" / RELEASE_MANIFEST).read_bytes())
        entries = []
        for name in ASSET_NAMES:
            data = (forged / name).read_bytes()
            for target in (out / "assets", files):
                (target / name).write_bytes(data)
            entries.append({"name": name, "sha256": hashlib.sha256(data).hexdigest(), "size": len(data)})
        manifest["assets"] = state["assets"] = entries
        data = (json.dumps(manifest, indent=2, sort_keys=True) + "\n").encode()
        for target in (out / "assets", files):
            (target / RELEASE_MANIFEST).write_bytes(data)
        digest = hashlib.sha256(data).hexdigest()
        state["releaseManifest"] = {"name": RELEASE_MANIFEST, "sha256": digest, "size": len(data)}
        (out / "release-state.json").write_text(json.dumps(state))
        listing = checkout / "build/release-recorded/release-recorded.json"
        handed = json.loads(listing.read_text())
        handed["files"] = [{**entry, "listedDigest": f"sha256:{entry['sha256']}"} for entry in [*entries, state["releaseManifest"]]]
        listing.write_text(json.dumps(handed))
        refused = self.phase(checkout, "verify", ok=False, RELEASE_MANIFEST_SHA256=digest)
        self.assertIn("package provenance revision does not match the tag commit", refused.stderr)

    def test_the_release_needs_a_credential_to_write(self) -> None:
        prepared, _ = self.prepare("0.3.0")
        refused = self.phase(self.handed_on(prepared), "record", ok=False, RELEASE_TOKEN="")
        self.assertIn("needs a credential", refused.stderr)

    # ---- the release App and the rulesets (ADR 0016 decision 1) ------------------------------------

    def test_only_the_release_app_creates_release_branches_and_tags(self) -> None:
        prepared, committed = self.prepare("0.3.0")
        publish = self.handed_on(prepared)
        # A token with Write that is not the App's: the pre-flight refuses before anything is written.
        refused = self.phase(publish, "record", ok=False, RELEASE_TOKEN=WRITE_TOKEN)
        self.assertIn('Ruleset "Release branches: created by the release App" restricts creating refs/heads/release/v0.3.0', refused.stderr)
        self.assertIn("this credential cannot bypass it", refused.stderr)
        self.assertEqual(self.fake.writes, [])
        # And GitHub itself refuses such a push, whatever a run believed.
        pushed = run("git", "-c", f"http.extraheader=Authorization: Basic {_basic(WRITE_TOKEN)}", "push", "--quiet",
                     f"{self.fake.origin('web')}/Zayin/Signage.git", f"{self.fixture.main()}:refs/tags/v0.3.0",
                     cwd=publish, check=False)
        self.assertNotEqual(pushed.returncode, 0)
        self.assertIn("GH013", pushed.stderr)
        self.assertNotIn("refs/tags/v0.3.0", self.fixture.refs())
        # With the App's token it records and publishes.
        self.publish(prepared)
        self.assertEqual(self.fixture.refs()["refs/tags/v0.3.0"], committed["commit"])
        # Nobody, the App included, moves a release tag.
        moved = run("git", "-c", f"http.extraheader=Authorization: Basic {_basic(APP_TOKEN)}", "push", "--quiet", "--force",
                    f"{self.fake.origin('web')}/Zayin/Signage.git", f"{self.fixture.main()}:refs/tags/v0.3.0",
                    cwd=publish, check=False)
        self.assertNotEqual(moved.returncode, 0)
        self.assertEqual(self.fixture.refs()["refs/tags/v0.3.0"], committed["commit"])

    def test_a_ruleset_the_app_cannot_bypass_stops_record_before_any_write(self) -> None:
        tags = next(ruleset for ruleset in self.fake.rulesets if ruleset["name"].startswith("Release tags: created"))
        tags["bypass_actors"] = []
        # `prepare`'s read-only credential cannot see the bypass list: a warning, which `record` settles.
        checkout = self.fixture.clone("prepare")
        planned = self.phase(checkout, "plan")
        self.assertIn("warning: Ruleset", planned.stdout)
        prepared, _ = self.prepare("0.3.0")
        refused = self.phase(self.handed_on(prepared), "record", ok=False)
        self.assertIn('restricts creating refs/tags/v0.3.0, and this credential cannot bypass it', refused.stderr)
        self.assertEqual(self.fake.writes, [])

    def test_a_release_that_does_not_become_immutable_is_not_finished(self) -> None:
        self.fake.immutable_releases = False
        prepared, _ = self.prepare("0.3.0")
        publish = self.publish(prepared, finalize=False)
        refused = self.phase(publish, "finalize", ok=False)
        self.assertIn("Release v0.3.0 is not immutable.", refused.stderr)
        self.assertFalse((publish / "build/release-prepared/release-report.json").exists())

    def test_two_drafts_for_the_version_are_refused(self) -> None:
        prepared, _ = self.prepare("0.3.0")
        self.fake.add_release("v0.3.0", body="one")
        self.fake.add_release("v0.3.0", body="two")
        refused = self.phase(self.handed_on(prepared), "record", ok=False)
        self.assertIn("2 draft releases name v0.3.0", refused.stderr)
        self.assertNotIn("refs/heads/release/v0.3.0", self.fixture.refs())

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
        self.assertFalse(any("/pulls" in path for _, _, path in self.fake.writes))
        branches = sorted(ref for ref in self.fixture.refs() if ref.startswith("refs/heads/"))
        self.assertEqual(branches, ["refs/heads/main", "refs/heads/release/v0.3.0", "refs/heads/release/v0.3.1",
                                    "refs/heads/release/v0.4.0"])

    def test_a_main_that_states_a_release_version_is_refused(self) -> None:
        versions.apply(self.fixture.seed, "0.3.0")
        git(self.fixture.seed, "commit", "--quiet", "-am", "Merge pull request #50 from x/y\n\nSet 0.3.0")
        git(self.fixture.seed, "push", "--quiet", str(self.fixture.origin), "main")
        self.fixture.passed(self.fixture.main())
        refused = self.phase(self.fixture.clone("refused"), "plan", ok=False)
        self.assertIn("main states '0.3.0' in package.json, not 0.0.0-development", refused.stderr)
        self.assertEqual(self.fake.writes, [])

    def test_the_latest_release_is_read_from_published_releases_as_well_as_tags(self) -> None:
        # A published release the tags of this clone do not show is still a released version.
        self.fake.add_release("v0.3.0", name="Signage v0.3.0", draft=False)
        refused = self.phase(self.fixture.clone("refused"), "plan", ok=False, RELEASE_VERSION="0.2.1")
        self.assertIn("does not follow 0.3.0", refused.stderr)


def _basic(token: str) -> str:
    import base64
    return base64.b64encode(f"x-access-token:{token}".encode()).decode()


# ---------------------------------------------------------------------------------------------------
# The GitHub client's own rules (Ekklesia's release-github.ts, which it mirrors)
# ---------------------------------------------------------------------------------------------------


class GitHubClientTest(unittest.TestCase):
    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.fake = FakeGitHub(Path(temporary.name), contexts=CONTEXTS)
        self.addCleanup(self.fake.close)
        self.client = release_github.GitHub("Zayin/Signage", self.fake.origin("api"), self.fake.origin("uploads"),
                                            self.fake.origin("web"), APP_TOKEN)

    def test_the_credential_goes_only_to_the_api_and_upload_hosts(self) -> None:
        release = self.fake.add_release("v0.3.0")
        uploaded = release_github.upload_asset(self.client, release["id"], "a.txt", b"bytes")
        self.assertEqual(release_github.asset_bytes(self.client, uploaded["id"]), b"bytes")
        seen = {server: {auth for name, _, _, auth in self.fake.requests if name == server} for server in ("api", "uploads", "downloads")}
        self.assertEqual(seen["api"], {f"Bearer {APP_TOKEN}"})
        self.assertEqual(seen["uploads"], {f"Bearer {APP_TOKEN}"})
        self.assertEqual(seen["downloads"], {None})
        # Once a read leaves its origin it carries no credential for the rest of the way, even to
        # another of GitHub's own hosts.
        self.fake.intercept = lambda server, method, path: (302, {"Location": f"{self.fake.origin('uploads')}/moved"}, b"") \
            if server == "api" and path.endswith("/releases") else None
        with self.assertRaises(release_github.ServerError):
            release_github.list_releases(self.client)
        self.assertEqual([auth for _, _, path, auth in self.fake.requests if path == "/moved"], [None])

    def test_a_write_never_follows_a_redirect(self) -> None:
        self.fake.intercept = lambda server, method, path: (307, {"Location": f"{self.fake.origin('api')}/elsewhere"}, b"") \
            if method == "POST" else None
        with self.assertRaises(release_github.ServerError) as raised:
            release_github.api(self.client, "POST", "/releases", {"tag_name": "v0.3.0"})
        self.assertIn("a write never follows a redirect", str(raised.exception))
        self.assertFalse(any(path == "/elsewhere" for *_, path, _ in self.fake.requests))

    def test_a_read_follows_only_approved_redirects(self) -> None:
        cases = {
            "another host": ("https://elsewhere.invalid/x", "not an approved download origin"),
            "a download origin over HTTP": ("http://objects.githubusercontent.com/x", "not an approved download origin"),
        }
        for case, (location, reason) in cases.items():
            with self.subTest(case=case):
                self.fake.intercept = lambda server, method, path, location=location: (302, {"Location": location}, b"")
                with self.assertRaises(release_github.ServerError) as raised:
                    release_github.api(self.client, "GET", "/releases")
                self.assertIn(reason, str(raised.exception))
        self.assertIsNone(release_github.redirect_problem("https://api.github.com/x", "https://objects.githubusercontent.com/y"))
        self.assertIsNotNone(release_github.redirect_problem("https://api.github.com/x", "http://127.0.0.1:1/y"))
        self.fake.intercept = lambda server, method, path: (302, {"Location": f"{self.fake.origin('api')}{path}"}, b"")
        with self.assertRaises(release_github.ServerError) as raised:
            release_github.api(self.client, "GET", "/releases")
        self.assertIn("redirected too often", str(raised.exception))

    def test_errors_name_the_request_never_the_credential_or_the_body(self) -> None:
        self.fake.intercept = lambda server, method, path: (500, {}, f"secret {APP_TOKEN}".encode())
        with self.assertRaises(release_github.ServerError) as raised:
            release_github.api(self.client, "GET", "/releases")
        self.assertEqual(str(raised.exception), "GET /repos/Zayin/Signage/releases failed with HTTP 500.")
        self.assertNotIn(APP_TOKEN, repr(self.client))

    def test_listings_follow_every_page_and_stop_at_the_limit(self) -> None:
        self.fake.page_size = 2
        for index in range(5):
            self.fake.add_release(f"v0.0.{index}", draft=False)
        self.assertEqual(len(release_github.list_releases(self.client)), 5)
        self.fake.page_size = 1
        with unittest.mock.patch.object(release_github, "MAX_PAGES", 3):
            with self.assertRaises(release_github.ServerError) as raised:
                release_github.list_releases(self.client)
        self.assertIn("more pages than can be read", str(raised.exception))

    def test_ruleset_patterns_follow_github(self) -> None:
        match = release_github.ref_pattern_matches
        self.assertTrue(match("refs/heads/release/v*", "refs/heads/release/v0.3.0"))
        self.assertFalse(match("refs/heads/release/v*", "refs/heads/release/v0.3.0/x"))
        self.assertTrue(match("refs/heads/release/**", "refs/heads/release/v0.3.0/x"))
        self.assertTrue(match("refs/tags/v?.?.?", "refs/tags/v0.3.0"))
        self.assertFalse(match("refs/tags/v?.?.?", "refs/tags/v0.30.0"))
        self.assertTrue(match("~ALL", "refs/tags/anything"))
        self.assertTrue(match("~DEFAULT_BRANCH", "refs/heads/main"))
        self.assertFalse(match("~DEFAULT_BRANCH", "refs/heads/release/v0.3.0"))
        self.assertFalse(match("refs/tags/v1.0", "refs/tags/v1x0"))

    def test_the_rulesets_say_whether_the_app_may_create_release_refs(self) -> None:
        refs = ["refs/heads/release/v0.3.0", "refs/tags/v0.3.0"]
        self.assertEqual(release_github.ruleset_verdict(self.client, refs, self_app=True, app_id=APP_ID), ([], []))
        writer = release_github.GitHub(*self.client_fields(), WRITE_TOKEN)
        problems, _ = release_github.ruleset_verdict(writer, refs, self_app=True, app_id=APP_ID)
        self.assertEqual(len(problems), 2)
        reader = release_github.GitHub(*self.client_fields(), READ_TOKEN)
        problems, warnings = release_github.ruleset_verdict(reader, refs, self_app=False, app_id=APP_ID)
        self.assertEqual((problems, len(warnings)), ([], 2))
        # A ruleset that is only evaluated, or whose required checks spare a new ref, stops nothing.
        for ruleset in self.fake.rulesets:
            if ruleset["name"].startswith("Release tags: created"):
                ruleset["enforcement"] = "evaluate"
            if ruleset["name"].startswith("Release branches: created"):
                ruleset["rules"] = [{"type": "required_status_checks", "parameters": {"do_not_enforce_on_create": True}}]
        self.assertEqual(release_github.ruleset_verdict(writer, refs, self_app=True, app_id=APP_ID), ([], []))

    def client_fields(self) -> tuple[str, str, str, str]:
        return ("Zayin/Signage", self.fake.origin("api"), self.fake.origin("uploads"), self.fake.origin("web"))

    def test_an_anonymous_download_must_start_on_this_github(self) -> None:
        with self.assertRaises(release_github.ServerError) as raised:
            release_github.anonymous_bytes(self.client, "https://elsewhere.invalid/file")
        self.assertIn("is not a download from this GitHub", str(raised.exception))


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
