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
import dataclasses
import gzip
import hashlib
import importlib.util
import io
import json
import os
import re
import select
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
from fake_github import ADMIN_TOKEN, APP_ID, APP_TOKEN, PUSH_FILE_LIMIT, READ_TOKEN, WRITE_TOKEN, FakeGitHub  # noqa: E402

RELEASE = HERE / "release.py"
_release_spec = importlib.util.spec_from_file_location("release_tool", RELEASE)
assert _release_spec is not None and _release_spec.loader is not None
release_tool = importlib.util.module_from_spec(_release_spec)
sys.modules["release_tool"] = release_tool  # its dataclasses look their module up by name
_release_spec.loader.exec_module(release_tool)
UNFINISHED = ".github/unfinished-releases.txt"
EARLIER = ".github/earlier-releases.txt"
TOKENS = (APP_TOKEN, READ_TOKEN, WRITE_TOKEN, ADMIN_TOKEN)
MAINTAINER = "jpeet1218"
CONTEXTS = ("lint", "typecheck", "test", "build", "package", "integration")
SEEDED = (*versions.VERSION_FILES, ".github/release-maintainers.txt")
# The jobs that hold the release App's token; `prepare`'s phases and `authorize` hold the job's own.
APP_PHASES = {"record", "finalize", "abandon"}
# The jobs after `prepare`, which trust its artifact only at the release manifest's SHA-256.
SEALED_PHASES = {"record", "verify", "authorization", "finalize"}
RELEASE_MANIFEST = "ekklesia-release-manifest.json"
AUTHORIZATION_BUNDLE = "ekklesia-release-authorization.sigstore.json"
AUTHORIZATION_REF = "refs/heads/release-authorization/v0.3.0"
REPOSITORY = "ZayinSoftware/Signage"
# The workflow run that signs, as Fulcio would certify it: Signage's release workflow on main, by the
# repository and owner IDs Ekklesia pins for Signage.
SIGNING_RUN = {"repository": REPOSITORY, "repositoryId": "1482795056", "ownerId": "364608089",
               "workflow": ".github/workflows/release.yml", "ref": "refs/heads/main", "trigger": "workflow_dispatch",
               "runner": "github-hosted", "runId": "4242", "runAttempt": "1"}
ASSET_NAMES = sorted([
    "signage-0.3.0-linux-x64-glibc.tar.gz", "signage-0.3.0-linux-x64-glibc.tar.gz.sha256",
    "signage-0.3.0-linux-x64-glibc-corresponding-source.tar.gz",
    "signage-0.3.0-linux-x64-glibc-corresponding-source.tar.gz.sha256",
    "signage-0.3.0-linux-x64-glibc.redistribution.json", "signage-0.3.0-linux-x64-glibc.source-notice.txt",
])


# ---------------------------------------------------------------------------------------------------
# Ekklesia's release authorization code, its pinned verifier, and a test Sigstore (Joey's choice A on
# ADR 0016 decision 4): the tests take Ekklesia's code from the Ekklesia main commit
# ci/platform-main.env pins, so they prove Ekklesia's verifier accepts what Signage signs. A release
# takes it only from the released Ekklesia ci/platform.env pins.
# ---------------------------------------------------------------------------------------------------


class Ekklesia:
    """The tests' copy of Ekklesia's code: `checkout` holds the pinned commit's files; `harness` the
    release authorization code with only the test Sigstore's root added to gh's arguments, as
    Ekklesia's own tests do; `archive` the pinned gh; `signer` the running test Sigstore."""

    checkout: Path
    harness: Path
    archive: Path
    signer: subprocess.Popen
    predicate_type: str
    work: tempfile.TemporaryDirectory

    @classmethod
    def start(cls) -> None:
        cls.work = tempfile.TemporaryDirectory()
        work = Path(cls.work.name)
        given = os.environ.get("SIGNAGE_TEST_EKKLESIA", "").strip()
        cls.checkout = Path(given) if given else cls.fetch(work / "ekklesia")
        script = cls.checkout / "deploy/scripts/release-authorization.mjs"
        archive = os.environ.get("SIGNAGE_TEST_GH_ARCHIVE", "").strip()
        cls.archive = Path(archive) if archive else work / "gh.tar.gz"
        if not archive:
            run("node", str(script), "acquire", str(cls.archive), cwd=work)
        cls.signer = subprocess.Popen(["node", str(HERE / "test_sigstore.mjs"), str(cls.checkout)],
                                      stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        root = work / "trusted_root.jsonl"
        root.write_text(json.loads(cls.read_line())["trustedRoot"], encoding="utf-8")
        cls.harness = work / "harness"
        cls.harness.mkdir()
        shutil.copyfile(cls.checkout / "deploy/scripts/github-release.mjs", cls.harness / "github-release.mjs")
        harnessed, count = re.subn(r'"--format",\s*"json",',
                                   lambda found: f'{found.group(0)} "--custom-trusted-root", {json.dumps(str(root))},',
                                   script.read_text(encoding="utf-8"))
        if count != 1:
            raise AssertionError("Ekklesia's verifier no longer ends gh's arguments as the harness expects.")
        (cls.harness / "release-authorization.mjs").write_text(harnessed, encoding="utf-8")
        described = run("node", str(HERE / "ekklesia-authorization.mjs"), str(cls.harness / "release-authorization.mjs"),
                        "describe", cwd=work).stdout
        cls.predicate_type = json.loads(described)["predicateType"]

    @staticmethod
    def fetch(target: Path) -> Path:
        """The Ekklesia commit ci/platform-main.env pins, fetched by its id."""
        pin = dict(line.split("=", 1) for line in (HERE / "platform-main.env").read_text().splitlines()
                   if line and not line.startswith("#"))
        target.mkdir(parents=True)
        run("git", "init", "--quiet", cwd=target)
        run("git", "fetch", "--quiet", "--no-tags", "--depth=1", pin["EKKLESIA_PLATFORM_REPOSITORY"],
            pin["EKKLESIA_PLATFORM_COMMIT"], cwd=target)
        run("git", "-c", "advice.detachedHead=false", "checkout", "--quiet", "--detach", pin["EKKLESIA_PLATFORM_COMMIT"],
            cwd=target)
        return target

    @classmethod
    def read_line(cls) -> str:
        assert cls.signer.stdout is not None
        # Never wait on a stuck signer for ever: a test fails instead.
        if not select.select([cls.signer.stdout], [], [], 120)[0]:
            raise AssertionError("The test Sigstore gave no answer in 120 s.")
        line = cls.signer.stdout.readline()
        if not line:
            raise AssertionError("The test Sigstore stopped.")
        return line

    @classmethod
    def sign(cls, statement: dict, run: dict) -> dict:
        assert cls.signer.stdin is not None
        cls.signer.stdin.write(json.dumps({"statement": statement, "run": run}) + "\n")
        cls.signer.stdin.flush()
        return json.loads(cls.read_line())["bundle"]

    @classmethod
    def stop(cls) -> None:
        if getattr(cls, "signer", None) is not None:
            cls.signer.terminate()
            cls.signer.wait()
        if getattr(cls, "work", None) is not None:
            cls.work.cleanup()


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def signed_authorization(fake: FakeGitHub, manifest: bytes, assets: dict[str, bytes], commit: str, run_id: str) -> bytes:
    """What `authorize` signs for a release manifest and its other files, built by Ekklesia's code and
    signed by the test Sigstore for the run `run_id` at `commit` (the manifest's base), stored by GitHub
    under each subject, as `actions/attest` writes the bundle."""
    request = {"manifest": base64.b64encode(manifest).decode(),
               "assets": [{"name": name, "sha256": sha256(data)} for name, data in assets.items()],
               "verification": [{"check": check, "result": "pass"} for check in release_tool.VERIFY_CHECKS],
               "run": {"id": run_id, "attempt": "1"}}
    answer = subprocess.run(["node", str(HERE / "ekklesia-authorization.mjs"), str(Ekklesia.harness / "release-authorization.mjs"),
                             "statement"], input=json.dumps(request), capture_output=True, text=True, check=True)
    statement = json.loads(answer.stdout.strip().splitlines()[-1])["statement"]
    bundle = Ekklesia.sign(statement, {**SIGNING_RUN, "commit": commit, "runId": run_id, "runAttempt": "1"})
    fake.attest(bundle, [subject["digest"]["sha256"] for subject in statement["subject"]])
    return (json.dumps(bundle, separators=(",", ":")) + "\n").encode()


def setUpModule() -> None:  # noqa: N802
    Ekklesia.start()


def tearDownModule() -> None:  # noqa: N802
    Ekklesia.stop()


def run(*args: str, cwd: Path, env: dict[str, str] | None = None, check: bool = True) -> subprocess.CompletedProcess:
    # Never the test runner's own input: a tool that reads it (Ekklesia's bridge reads its request from
    # it) would otherwise wait for as long as the runner's input stays open.
    result = subprocess.run(args, cwd=cwd, env=env, stdin=subprocess.DEVNULL, capture_output=True, text=True)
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
    """GitHub's `ZayinSoftware/Signage`, whose main holds Signage's real versioned files at `0.0.0-development`
    (ADR 0010), with releases v0.1.5 and v0.2.0, each with its tag and release branch on a release commit
    off main and published with its authorization, as the workflow finishes them: released versions exist only in tags and
    releases, never on main. The test's own pushes go through the file system and stand in for merges
    through main's queue."""

    def __init__(self, directory: Path, fake: FakeGitHub) -> None:
        self.directory = directory
        self.fake = fake
        self.origin = fake.bare
        # What a repository administrator verified of the kept copy's rulesets, as the release
        # environment holds it (`release.py rulesets`).
        self.verified_rulesets = ""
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
        git(self.seed, "push", "--quiet", str(self.origin), "main")
        for version in ("0.1.5", "0.2.0"):
            self.push_release(version)
        self.passed(self.main())
        for version, run_id in (("0.1.5", "1015"), ("0.2.0", "1020")):
            self.finished(version, run_id)

    def finished(self, version: str, run_id: str, base: str | None = None, **fields: object) -> dict:
        """The published release `finalize` leaves for a version tagged here: immutable, with the six
        files, its release manifest, and the authorization signed for them by the run that made it, at
        `base` (the release commit's parent unless another is named)."""
        tag = f"v{version}"
        commit = git(self.seed, "rev-parse", f"{tag}^{{commit}}")
        base = base or git(self.seed, "rev-parse", f"{commit}^")
        with tempfile.TemporaryDirectory() as scratch:
            built = gate_bundle(self.seed, Path(scratch) / "assets", version, commit)
            files = {path.name: path.read_bytes() for path in sorted(built.iterdir())}
        manifest = (json.dumps({
            "releaseManifest": 1, "repository": REPOSITORY, "version": version, "tag": tag, "branch": f"release/{tag}",
            "prerelease": True, "commit": commit, "base": base, "workflowRun": run_id,
            "assets": [{"name": name, "sha256": sha256(data), "size": len(data)} for name, data in files.items()],
            "packages": [], "main": {"rules": [{"type": "pull_request", "ruleset_id": 1}],
                                     "ci": {"kind": "push", "commit": base, "checkedCommit": base, "checks": []}},
            **fields,
        }, indent=2, sort_keys=True) + "\n").encode()
        bundle = signed_authorization(self.fake, manifest, files, base, run_id)
        release = self.fake.add_release(tag, draft=False, prerelease=True, name=f"Signage {tag}",
                                        target_commitish=commit, immutable=True)
        for name, data in {**files, RELEASE_MANIFEST: manifest, AUTHORIZATION_BUNDLE: bundle}.items():
            self.fake.put_asset(release, name, data)
        return release

    def commit_files(self, files: dict[str, bytes | None], title: str = "Record an unfinished release") -> str:
        """A reviewed change to main that writes (or, for None, removes) these files."""
        for path, data in files.items():
            target = self.seed / path
            if data is None:
                target.unlink()
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
        git(self.seed, "add", "-A")
        git(self.seed, "commit", "--quiet", "-m", f"Merge pull request #90 from ZayinSoftware/record\n\n{title}")
        git(self.seed, "push", "--quiet", str(self.origin), "main")
        head = self.main()
        self.passed(head)
        return head

    def record(self, *lines: str) -> str:
        """main's record of unfinished versions, with these lines."""
        return self.commit_files({UNFINISHED: ("".join(f"{line}\n" for line in lines)).encode()})

    def tag_release(self, version: str, at: str = "main") -> None:
        """A release commit off main's tip, or off `at` (the version edit, nothing else), tagged, as the
        workflow makes it."""
        git(self.seed, "checkout", "--quiet", "--detach", at)
        self.set_version(self.seed, version)
        git(self.seed, "commit", "--quiet", "-am", f"chore(release): {version}")
        git(self.seed, "tag", f"v{version}")
        git(self.seed, "checkout", "--quiet", "main")

    def push_release(self, version: str) -> None:
        """The version's tag, and its release branch at the same commit, on the server, as `record` makes them."""
        git(self.seed, "push", "--quiet", str(self.origin), f"refs/tags/v{version}",
            f"refs/tags/v{version}:refs/heads/release/v{version}")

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
            "GITHUB_REPOSITORY": "ZayinSoftware/Signage",
            "GITHUB_REF": "refs/heads/main",
            "GITHUB_SHA": git(checkout, "rev-parse", "HEAD"),
            "GITHUB_RUN_ID": SIGNING_RUN["runId"],
            "GITHUB_RUN_ATTEMPT": SIGNING_RUN["runAttempt"],
            # The tests' copy of Ekklesia's code and its pinned verifier; a release uses the ones it
            # fetches from ci/platform.env's commit and the verifier's own pin.
            "RELEASE_AUTHORIZATION_SCRIPT": str(Ekklesia.harness / "release-authorization.mjs"),
            "RELEASE_VERIFIER_ARCHIVE": str(Ekklesia.archive),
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
            "RELEASE_AUTHORIZATION_RULESETS": self.verified_rulesets,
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
        # What `authorize` handed to each `finalize` checkout: the bundle's and the manifest's SHA-256.
        self.authorized: dict[Path, dict[str, str]] = {}
        # A repository administrator verified the rulesets that protect the kept copy before the first
        # release, with their own credential: that is not one of the release's requests.
        self.fixture.verified_rulesets = self.verify_rulesets().stdout.strip()
        self.fake.requests.clear()

    def verify_rulesets(self, token: str = ADMIN_TOKEN, ok: bool = True) -> subprocess.CompletedProcess:
        """`release.py rulesets`, as a repository administrator runs it before a release."""
        return self.phase(self.fixture.seed, "rulesets", ok=ok, RELEASE_TOKEN=token)

    # The workflow, phase by phase. `prepare` runs in one checkout; `record` and `finalize` in a fresh
    # one, receiving only the artifact directory, as the jobs do.

    def phase(self, checkout: Path, name: str, *args: str, ok: bool = True, **env: str) -> subprocess.CompletedProcess:
        if name in SEALED_PHASES:
            env = {"RELEASE_MANIFEST_SHA256": self.sealed.get(checkout, ""), **env}
        if name == "finalize":
            env = {**self.authorized.get(checkout, {}), **env}
        result = run(sys.executable, str(RELEASE), name, *args, cwd=checkout,
                     env=self.fixture.environment(checkout, name, **env), check=False)
        self.outputs.append(result.stdout + result.stderr)
        if ok and result.returncode != 0:
            self.fail(f"release.py {name} failed:\n{result.stdout}\n{result.stderr}")
        if not ok:
            self.assertNotEqual(result.returncode, 0, f"release.py {name} should have refused:\n{result.stdout}")
        return result

    def prepare(self, version: str = "0.3.0", *, bundle=gate_bundle, **env: str) -> tuple[Path, dict]:
        # Each run's `prepare` has its own checkout, so an earlier run's artifact stays for a rerun.
        checkout = self.fixture.clone(f"prepare-{len(self.outputs)}")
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

    def handed_on(self, prepared: Path, name: str = "publish", *, at: str | None = None) -> Path:
        """A fresh checkout of main holding only what `prepare` handed on, as a later job has. A rerun
        of an earlier run's jobs checks out that run's commit, `at`."""
        checkout = self.fixture.clone(name, at)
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

    def publish(self, prepared: Path, *, finalize: bool = True, at: str | None = None, **env: str) -> Path:
        checkout = self.handed_on(prepared, at=at)
        self.phase(checkout, "record", **env)
        if finalize:
            self.verify(prepared, checkout, at=at, **env)
            self.authorize(prepared, checkout, at=at, **env)
            self.phase(checkout, "finalize", **env)
        return checkout

    def authorize(self, prepared: Path, into: Path, *, ok: bool = True, sign: bool = True,
                  at: str | None = None, **env: str) -> subprocess.CompletedProcess:
        """`authorize`, in its own fresh checkout with what `prepare` handed on, with the job's own
        read-only token: looks for an earlier authorization, signs as `actions/attest` does when there is
        none, verifies with Ekklesia's verifier, and hands the bundle to `into` for `finalize`."""
        checkout = self.handed_on(prepared, "authorize", at=at)
        work = checkout / "authorize-work"
        bundle = checkout / "build/release-authorized" / AUTHORIZATION_BUNDLE
        found = self.phase(checkout, "authorization", "find", "--bundle", str(bundle),
                           "--predicate", str(work / "predicate.json"), "--subjects", str(work / "subjects.txt"),
                           "--files", str(work / "release-files"), ok=ok, **env)
        if found.returncode != 0:
            return found
        if self.output(checkout, "found") == "false":
            if not sign:
                return found
            bundle.parent.mkdir(parents=True, exist_ok=True)
            commit = env.get("GITHUB_SHA") or git(checkout, "rev-parse", "HEAD")
            # The run that signs is the run `authorize` belongs to, as GitHub's OIDC token says.
            run_of = {"runId": env.get("GITHUB_RUN_ID", SIGNING_RUN["runId"]),
                      "runAttempt": env.get("GITHUB_RUN_ATTEMPT", SIGNING_RUN["runAttempt"])}
            # As actions/attest writes its bundle-path: the bundle as one line of compact JSON.
            signed = self.attest(work, commit, run_of)
            bundle.write_text(json.dumps(signed, separators=(",", ":")) + "\n", encoding="utf-8")
        verified = self.phase(checkout, "authorization", "verify", "--bundle", str(bundle),
                              "--files", str(work / "release-files"), ok=ok, **env)
        if verified.returncode == 0:
            if (into / "build/release-authorized").exists():
                shutil.rmtree(into / "build/release-authorized")
            shutil.copytree(checkout / "build/release-authorized", into / "build/release-authorized")
            self.authorized[into] = {"AUTHORIZATION_SHA256": self.output(checkout, "authorization_sha256"),
                                     "AUTHORIZED_MANIFEST_SHA256": self.output(checkout, "manifest_sha256")}
        return verified

    def attest(self, work: Path, commit: str, run: dict | None = None) -> dict:
        """What `actions/attest` does with the predicate and the subject checksums `authorize` wrote:
        an in-toto statement of them, signed for the workflow run at `commit`, stored by GitHub under
        each subject's SHA-256."""
        subjects = [line.split("  ", 1) for line in (work / "subjects.txt").read_text().splitlines() if line]
        statement = {
            "_type": "https://in-toto.io/Statement/v1",
            "subject": [{"name": name, "digest": {"sha256": digest}} for digest, name in subjects],
            "predicateType": Ekklesia.predicate_type,
            "predicate": json.loads((work / "predicate.json").read_text()),
        }
        bundle = Ekklesia.sign(statement, {**SIGNING_RUN, "commit": commit, **(run or {})})
        self.fake.attest(bundle, [digest for digest, _ in subjects])
        return bundle

    def verify(self, prepared: Path, recorded: Path, *, ok: bool = True, at: str | None = None,
               **env: str) -> subprocess.CompletedProcess:
        """`verify`, in its own fresh checkout with what `prepare` and `record` handed on."""
        checkout = self.handed_on(prepared, "verify", at=at)
        shutil.copytree(recorded / "build/release-recorded", checkout / "build/release-recorded")
        return self.phase(checkout, "verify", ok=ok, **env)

    def release(self, version: str = "0.3.0", **env: str) -> dict:
        prepared, committed = self.prepare(version, **env)
        self.publish(prepared, RELEASE_VERSION=version)
        return committed

    def release_for(self, tag: str) -> dict:
        return self.fake.release_for(tag)

    def releases_of(self, tag: str) -> list[dict]:
        """Every release, draft or published, that names `tag`."""
        return [release for release in self.fake.releases.values() if release["tag_name"] == tag]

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

        # Branch, tag, and release, all at the release commit, with the six assets, the release
        # manifest and its authorization. Published, immutable, a pre-release, and not GitHub's latest
        # release.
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
        self.assertEqual(sorted(self.fake.asset_names(release)),
                         sorted([*ASSET_NAMES, RELEASE_MANIFEST, AUTHORIZATION_BUNDLE]))

        # The authorization: one signature, by this run, of the release manifest and every file, kept
        # in GitHub's attestation store, and on release-authorization/v0.3.0 with the release manifest it
        # signed, which names every file: a commit of its own that holds exactly those two (ADR 0020).
        manifest = self.published_file("v0.3.0", RELEASE_MANIFEST)
        bundle = self.published_file("v0.3.0", AUTHORIZATION_BUNDLE)
        stored = self.fake.attestations[hashlib.sha256(manifest).hexdigest()]
        self.assertEqual(len(stored), 1)
        self.assertEqual(json.dumps(stored[0]["bundle"], separators=(",", ":")).encode() + b"\n", bundle)
        statement = json.loads(base64.b64decode(json.loads(bundle)["dsseEnvelope"]["payload"]))
        self.assertEqual(statement["predicateType"], Ekklesia.predicate_type)
        self.assertEqual(statement["predicate"]["run"], {"id": "4242", "attempt": "1"})
        self.assertEqual(sorted(subject["name"] for subject in statement["subject"]), sorted([*ASSET_NAMES, RELEASE_MANIFEST]))
        kept = refs[AUTHORIZATION_REF]
        self.assertEqual(git(origin, "rev-list", "--parents", "-n", "1", kept), kept)
        listed = git(origin, "ls-tree", "--name-only", kept).splitlines()
        self.assertEqual(sorted(listed), sorted([RELEASE_MANIFEST, AUTHORIZATION_BUNDLE]))
        for name in listed:
            blob = subprocess.run(["git", "cat-file", "blob", f"{kept}:{name}"], cwd=origin, capture_output=True, check=True)
            self.assertEqual(blob.stdout, self.published_file("v0.3.0", name))

        # Only the release App wrote: the draft, the assets, the three refs and the publication. Each
        # published file was read back as anyone would, and storage never saw a credential.
        self.assertEqual({who for who, _, _ in self.fake.writes}, {"app"})
        self.assertEqual(len([write for write in self.fake.writes if write[1] == "PUSH"]), 3)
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
        self.assertEqual(self.releases_of("v0.3.0"), [])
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
            "0.2.0": "Version 0.2.0 is already released: tag v0.2.0 and its published release exist.",
            "0.1.5": "Version 0.1.5 is already released: tag v0.1.5 and its published release exist.",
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

    def test_releases_made_before_the_move_to_github_are_never_made_again(self) -> None:
        # Ekklesia ADR 0108 §13: the Gitea releases have no tags here, so main's reviewed record lists
        # them, and they count as released like any tag (here above the fixture's v0.1.5 and v0.2.0).
        self.fixture.commit_files({EARLIER: b"# Released on Gitea.\n0.1.1\n0.2.0\n0.3.0  # the highest\n"},
                                  "Record the releases made before the move to GitHub")
        checkout = self.fixture.clone("earlier")
        cases = {
            "0.3.0": "Version 0.3.0 already exists. A version is never reused.",
            "0.1.1": "Version 0.1.1 already exists. A version is never reused.",
            "0.2.1": "does not follow 0.3.0",
            "0.1.0": "does not follow 0.3.0",
        }
        for version, reason in cases.items():
            with self.subTest(version=version):
                refused = self.phase(checkout, "plan", ok=False, RELEASE_VERSION=version)
                self.assertIn(reason, refused.stderr)
        self.assertEqual(self.fake.writes, [])
        # The next version after the highest of them is a release like any other.
        committed = self.release("0.3.1")
        self.assertEqual(self.fixture.refs()["refs/tags/v0.3.1"], committed["commit"])

    def test_an_unreadable_record_of_earlier_releases_stops_every_run(self) -> None:
        # A version it cannot read could be made again, so the run refuses rather than skip it.
        for data, reason in (
            (b"0.3.0\nv0.2.0\n", f'{EARLIER} lists "v0.2.0", which is not MAJOR.MINOR.PATCH.'),
            (b"0.3.0\n0.3.0\n", f"{EARLIER} lists 0.3.0 twice."),
            (b"0.3.0\n\xff\n", f"{EARLIER} is not UTF-8 text."),
        ):
            with self.subTest(reason=reason):
                self.fixture.commit_files({EARLIER: data}, "Change the earlier releases")
                refused = self.phase(self.fixture.clone(f"unreadable-{len(self.outputs)}"), "plan", ok=False,
                                     RELEASE_VERSION="0.3.1")
                self.assertIn(reason, refused.stderr)
        self.assertEqual(self.fake.writes, [])

    def test_the_record_of_earlier_releases_lists_the_gitea_inventory(self) -> None:
        # Checked against the Gitea archive on 2026-12-04: v0.1.1 to v0.1.5, v0.2.0 and v0.3.0, each
        # tag with a published release, and no v0.1.0. The fixture seeds none of it, so its own
        # versions stand in.
        found, problems = release_tool.earlier_releases((ROOT / EARLIER).read_text(encoding="utf-8"))
        self.assertEqual(problems, [])
        self.assertEqual(found, ["0.1.1", "0.1.2", "0.1.3", "0.1.4", "0.1.5", "0.2.0", "0.3.0"])
        self.assertEqual(release_tool.EARLIER_RELEASES_FILE, EARLIER)
        self.assertNotIn(EARLIER, SEEDED)
        self.assertIn(f"/{EARLIER} @jpeet1218", (ROOT / ".github/CODEOWNERS").read_text(encoding="utf-8").splitlines())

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
        self.assertEqual(len(self.releases_of("v0.3.0")), 1)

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
        # Interrupted in `record`: the branch, the tag and a draft with half its assets exist.
        prepared, first = self.prepare("0.3.0")
        self.publish(prepared, finalize=False)
        draft = self.release_for("v0.3.0")
        self.assertTrue(draft["draft"])
        self.assertEqual(self.fixture.refs()["refs/tags/v0.3.0"], first["commit"])
        for name in self.fake.asset_names(draft)[3:]:
            self.fake.drop_asset(draft, name)

        uploads = len([write for write in self.fake.writes if "/assets?name=" in write[2]])
        second, committed = self.prepare("0.3.0", GITHUB_RUN_ID="4343")
        self.assertEqual(json.loads((second / "build/release-prepared/release-plan.json").read_text())["mode"], "resume")
        self.assertEqual(committed["commit"], first["commit"])
        self.assertFalse(committed["created"])
        self.publish(second, GITHUB_RUN_ID="4343")
        # Three of the six files and the release manifest were missing, and the authorization is new;
        # nothing present was uploaded again.
        self.assertEqual(len([write for write in self.fake.writes if "/assets?name=" in write[2]]) - uploads, 5)
        self.assertEqual(self.fixture.refs()["refs/tags/v0.3.0"], first["commit"])
        self.assertFalse(self.release_for("v0.3.0")["draft"])
        self.assertEqual(len(self.releases_of("v0.3.0")), 1)

        # Once released, it is never released again.
        refused = self.phase(self.fixture.clone("again"), "plan", ok=False)
        self.assertIn("already released", refused.stderr)

    def test_a_release_whose_main_moved_on_is_finished_by_rerunning_its_own_run(self) -> None:
        # Interrupted after `record`, and main moved on meanwhile.
        prepared, first = self.prepare("0.3.0")
        self.publish(prepared, finalize=False)
        self.fixture.passed(self.fixture.merge("feat: landed meanwhile", 70))

        # A new run resumes the recorded commit, not a new one, but runs at main's new commit, which
        # its signature would name: it records and verifies, and signs nothing.
        second, committed = self.prepare("0.3.0", GITHUB_RUN_ID="4343")
        self.assertEqual(committed["commit"], first["commit"])
        recorded = self.publish(second, finalize=False, GITHUB_RUN_ID="4343")
        self.verify(second, recorded, GITHUB_RUN_ID="4343")
        refused = self.authorize(second, recorded, ok=False, GITHUB_RUN_ID="4343")
        self.assertIn(f"not v0.3.0's base {first['parent'][:8]}", refused.stderr)
        self.assertIn("re-run the failed jobs of the run that recorded it", refused.stderr)
        self.assertEqual(self.stored(), 0)
        self.assertNotIn(AUTHORIZATION_REF, self.fixture.refs())
        self.assertTrue(self.release_for("v0.3.0")["draft"])

        # Re-running the first run's jobs runs at its base, with its own inputs, and finishes it.
        self.publish(prepared, at=first["parent"])
        self.assertFalse(self.release_for("v0.3.0")["draft"])
        self.assertEqual(self.fixture.refs()["refs/tags/v0.3.0"], first["commit"])
        manifest = json.loads(self.published_file("v0.3.0", RELEASE_MANIFEST))
        self.assertEqual((manifest["base"], manifest["workflowRun"]), (first["parent"], SIGNING_RUN["runId"]))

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
        self.authorize(again, publish)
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
        publish = self.handed_on(prepared)
        self.authorize(prepared, publish)
        refused = self.phase(publish, "finalize", ok=False)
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
        publish = self.handed_on(prepared)
        self.authorize(prepared, publish)
        self.fake.intercept = attach_meanwhile
        refused = self.phase(publish, "finalize", ok=False)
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
            "releaseManifest": 1, "repository": "ZayinSoftware/Signage", "version": "0.3.0", "tag": "v0.3.0",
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
        publish = self.handed_on(prepared)
        self.authorize(prepared, publish)
        self.phase(publish, "finalize")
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

    def test_a_file_larger_than_github_takes_stops_a_dry_run(self) -> None:
        # Found by the practice run, before anything is made or signed (ADR 0020 decision 3).
        checkout = self.fixture.clone("prepare")
        dry = {"RELEASE_DRY_RUN": "true"}
        self.phase(checkout, "plan", **dry)
        self.phase(checkout, "commit", **dry)
        committed = json.loads((checkout / "build/release-prepared/commit.json").read_text())
        git(checkout, "checkout", "--quiet", "--detach", committed["commit"])
        assets = gate_bundle(checkout, checkout.parent / "gate-assets", "0.3.0", committed["commit"])
        source = next(path for path in assets.iterdir() if path.name.endswith("-corresponding-source.tar.gz"))
        os.truncate(source, 2 * 1024**3)
        refused = self.phase(checkout, "seal", str(assets), ok=False, **dry)
        self.assertIn(f"{source.name} is 2,147,483,648 bytes. GitHub takes a release file only under 2,147,483,648 bytes",
                      refused.stderr)
        self.assertFalse((checkout / "build/release-prepared/release-state.json").exists())

        # GitHub's limit in a push stops only the files that are kept through one.
        sizes = release_tool.file_size_problems
        self.assertEqual(sizes({source.name: 2 * 1024**3 - 1, RELEASE_MANIFEST: PUSH_FILE_LIMIT, "a notice": 0}), [])
        self.assertEqual(sizes({source.name: PUSH_FILE_LIMIT + 1, RELEASE_MANIFEST: PUSH_FILE_LIMIT + 1}),
                         [f"{RELEASE_MANIFEST} is 104,857,601 bytes. GitHub takes a file in a push only up to 104,857,600 bytes, "
                          "so `finalize` could not keep it."])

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
        publish = self.handed_on(prepared)
        self.authorize(prepared, publish)
        refused = self.phase(publish, "finalize", ok=False)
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
                     f"{self.fake.origin('web')}/ZayinSoftware/Signage.git", f"{self.fixture.main()}:refs/tags/v0.3.0",
                     cwd=publish, check=False)
        self.assertNotEqual(pushed.returncode, 0)
        self.assertIn("GH013", pushed.stderr)
        self.assertNotIn("refs/tags/v0.3.0", self.fixture.refs())
        # With the App's token it records and publishes.
        self.publish(prepared)
        self.assertEqual(self.fixture.refs()["refs/tags/v0.3.0"], committed["commit"])
        # Nobody, the App included, moves a release tag.
        moved = run("git", "-c", f"http.extraheader=Authorization: Basic {_basic(APP_TOKEN)}", "push", "--quiet", "--force",
                    f"{self.fake.origin('web')}/ZayinSoftware/Signage.git", f"{self.fixture.main()}:refs/tags/v0.3.0",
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
        self.authorize(prepared, publish)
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

    # ---- the release authorization (ADR 0016 decisions 4 and 5) ---------------------------------------

    def stored(self, version: str = "0.3.0") -> int:
        """How many authorizations of `version` GitHub's attestation store holds, each counted once."""
        def version_of(bundle: dict) -> object:
            statement = json.loads(base64.b64decode(bundle["dsseEnvelope"]["payload"]))
            return statement["predicate"].get("version")
        return len({json.dumps(entry["bundle"], sort_keys=True)
                    for entries in self.fake.attestations.values() for entry in entries
                    if version_of(entry["bundle"]) == version})

    def test_a_rerun_hands_on_what_its_run_signed_and_never_signs_again(self) -> None:
        # The run signed, and `finalize` failed before it kept anything: the rerun's `authorize`
        # finds the run's own authorization in GitHub's store and signs nothing.
        prepared, _ = self.prepare("0.3.0")
        publish = self.publish(prepared, finalize=False)
        self.verify(prepared, publish)
        self.authorize(prepared, publish)
        self.assertEqual(self.stored(), 1)
        self.publish(prepared)
        self.assertEqual(self.stored(), 1)
        self.assertIn("found in the attestation store", "\n".join(self.outputs))
        self.assertFalse(self.release_for("v0.3.0")["draft"])

    def test_a_rerun_after_the_authorization_was_kept_publishes_the_kept_one(self) -> None:
        # `finalize` kept the authorization, then failed to publish: the rerun takes the kept copy,
        # signs nothing, leaves the kept copy as it is, and publishes.
        prepared, _, kept = self.kept_then_refused_publication()
        self.publish(prepared)
        self.assertEqual(self.stored(), 1)
        self.assertIn("found in the kept copy", "\n".join(self.outputs))
        self.assertEqual(self.fixture.refs()[AUTHORIZATION_REF], kept)
        self.assertFalse(self.release_for("v0.3.0")["draft"])

    def test_a_new_run_of_an_authorized_version_is_never_signed(self) -> None:
        # The first run signed; a new run seals its own manifest, naming its own run, and is refused:
        # a version has one authorization.
        prepared, _ = self.prepare("0.3.0")
        publish = self.publish(prepared, finalize=False)
        self.verify(prepared, publish)
        self.authorize(prepared, publish)
        signed = (prepared / "build/release-prepared/assets" / RELEASE_MANIFEST).read_bytes()
        again, _ = self.prepare("0.3.0", GITHUB_RUN_ID="4343")
        # The draft's manifest is the only copy of what was signed outside the first run's artifact:
        # the new run's `record` never replaces it while nothing is kept.
        recorded = self.handed_on(again, "record-again")
        refused = self.phase(recorded, "record", ok=False, GITHUB_RUN_ID="4343")
        self.assertIn(f"holds the {RELEASE_MANIFEST} that v0.3.0's release authorization signed, and that "
                      "authorization is not kept yet", refused.stderr)
        self.assertEqual(self.published_file("v0.3.0", RELEASE_MANIFEST), signed)
        # `record` holds the release App's token, which GitHub does not let read attestations (it holds
        # contents only): it read the store as anyone does, and never with that token.
        store = [(identity, path) for server, method, path, identity in self.fake.requests
                 if server == "api" and "/attestations/" in path]
        self.assertTrue(store)
        self.assertNotIn(f"Bearer {APP_TOKEN}", {identity for identity, _ in store})
        refused = self.authorize(again, recorded, ok=False, GITHUB_RUN_ID="4343")
        self.assertIn("already authorized (in the attestation store) for another release manifest", refused.stderr)
        self.assertIn("One authorization per version", refused.stderr)
        self.assertEqual(self.stored(), 1)

        # Once the first run kept it, a new run hands on the kept authorization, and still signs nothing.
        self.publish(prepared)
        self.authorize(again, recorded, GITHUB_RUN_ID="4343")
        self.assertIn("found in the kept copy", self.outputs[-2])
        self.assertEqual(self.stored(), 1)

    def test_record_never_replaces_a_signed_manifest_it_cannot_check(self) -> None:
        # The attestation store is read without a credential, so a repository anyone cannot read is a
        # refusal: an empty answer there is never taken for an empty store.
        prepared, _ = self.prepare("0.3.0")
        publish = self.publish(prepared, finalize=False)
        self.verify(prepared, publish)
        self.authorize(prepared, publish)
        signed = (prepared / "build/release-prepared/assets" / RELEASE_MANIFEST).read_bytes()
        again, _ = self.prepare("0.3.0", GITHUB_RUN_ID="4343")
        recorded = self.handed_on(again, "record-again")
        self.fake.public = False
        refused = self.phase(recorded, "record", ok=False, GITHUB_RUN_ID="4343")
        self.assertIn("The repository is not public, so its attestation store cannot be read without a credential", refused.stderr)
        self.assertEqual(self.published_file("v0.3.0", RELEASE_MANIFEST), signed)

    def test_a_new_run_of_a_kept_version_publishes_the_kept_manifest(self) -> None:
        # The first run kept its authorization, then could not publish. A new run (not a rerun) seals
        # its own release manifest, naming its own run; it publishes the kept one, never its own, with
        # the files it built, which the kept one names, and signs nothing (ADR 0020 decision 2).
        _, _, kept = self.kept_then_refused_publication()
        def kept_file(name: str) -> bytes:
            return subprocess.run(["git", "cat-file", "blob", f"{kept}:{name}"], cwd=self.fixture.origin,
                                  capture_output=True, check=True).stdout

        kept_manifest, kept_bundle = kept_file(RELEASE_MANIFEST), kept_file(AUTHORIZATION_BUNDLE)
        again, _ = self.prepare("0.3.0", GITHUB_RUN_ID="4343")
        own_manifest = (again / "build/release-prepared/assets" / RELEASE_MANIFEST).read_bytes()
        self.assertNotEqual(own_manifest, kept_manifest)
        recorded = self.publish(again, finalize=False, GITHUB_RUN_ID="4343")
        # `record` put this run's own release manifest on the draft; `verify` checks the draft against it.
        self.assertEqual(self.published_file("v0.3.0", RELEASE_MANIFEST), own_manifest)
        self.verify(again, recorded, GITHUB_RUN_ID="4343")
        self.authorize(again, recorded, GITHUB_RUN_ID="4343")
        self.assertIn("found in the kept copy", self.outputs[-2])
        self.assertEqual(self.stored(), 1)
        self.phase(recorded, "finalize", GITHUB_RUN_ID="4343")
        release = self.release_for("v0.3.0")
        self.assertFalse(release["draft"])
        self.assertEqual(sorted(self.fake.asset_names(release)), sorted([*ASSET_NAMES, RELEASE_MANIFEST, AUTHORIZATION_BUNDLE]))
        self.assertEqual(self.published_file("v0.3.0", RELEASE_MANIFEST), kept_manifest)
        self.assertEqual(json.loads(kept_manifest)["workflowRun"], SIGNING_RUN["runId"])
        self.assertEqual(self.published_file("v0.3.0", AUTHORIZATION_BUNDLE), kept_bundle)
        self.assertEqual(self.fixture.refs()[AUTHORIZATION_REF], kept)
        report = json.loads((recorded / "build/release-prepared/release-report.json").read_text())
        self.assertEqual(report["from"], "kept copy")
        self.assertEqual(report["releaseManifestSha256"], hashlib.sha256(kept_manifest).hexdigest())

    def test_a_new_run_never_publishes_a_kept_copy_of_another_release(self) -> None:
        # Whatever the kept copy holds that is not exactly this release, a new run publishes nothing and
        # signs nothing, and the kept copy is never changed.
        _, _, kept = self.kept_then_refused_publication()
        seed = self.fixture.seed
        git(seed, "fetch", "--quiet", str(self.fixture.origin), AUTHORIZATION_REF)
        entries = {line.split("\t", 1)[1]: line.split("\t", 1)[0] for line in git(seed, "ls-tree", "FETCH_HEAD").splitlines()}

        def blob(data: bytes) -> str:
            return subprocess.run(["git", "hash-object", "-w", "--stdin"], cwd=seed, input=data,
                                  capture_output=True, check=True).stdout.decode().strip()

        def plant(changed: dict[str, bytes]) -> str:
            tree = dict(entries)
            for name, data in changed.items():
                tree[name] = f"100644 blob {blob(data)}"
            listing = "".join(f"{mode}\t{name}\n" for name, mode in sorted(tree.items()))
            made = subprocess.run(["git", "mktree"], cwd=seed, input=listing.encode(), capture_output=True, check=True)
            commit = git(seed, "commit-tree", made.stdout.decode().strip(), "-m", "another kept copy")
            git(seed, "push", "--quiet", "--force", str(self.fixture.origin), f"{commit}:{AUTHORIZATION_REF}")
            return commit

        manifest = json.loads(git(seed, "show", f"FETCH_HEAD:{RELEASE_MANIFEST}"))
        notice = next(asset for asset in manifest["assets"] if asset["name"].endswith(".source-notice.txt"))
        others = [asset for asset in manifest["assets"] if asset is not notice]
        differs = "keeps another release of v0.3.0 (its version, commits, classification or files differ)"
        cases = {
            "a manifest of another release": ({RELEASE_MANIFEST: json.dumps({**manifest, "prerelease": not manifest["prerelease"]}).encode()},
                                              "keeps another release of v0.3.0"),
            "not a release manifest": ({RELEASE_MANIFEST: b"{}\n"}, "keeps another release of v0.3.0"),
            "a manifest that names other bytes of a file": (
                {RELEASE_MANIFEST: json.dumps({**manifest, "assets": [*others, {**notice, "sha256": sha256(b"another notice\n")}]}).encode()},
                differs),
            "a manifest that names one file less": ({RELEASE_MANIFEST: json.dumps({**manifest, "assets": others}).encode()}, differs),
            "another file": ({"extra.txt": b"not built by this release\n"},
                             f"holds other files than the authorization and {RELEASE_MANIFEST}"),
            "a file the release carries": ({notice["name"]: b"source notice\n"},
                                           f"holds other files than the authorization and {RELEASE_MANIFEST}"),
        }
        again, _ = self.prepare("0.3.0", GITHUB_RUN_ID="4343")
        recorded = self.publish(again, finalize=False, GITHUB_RUN_ID="4343")
        for case, (changed, reason) in cases.items():
            with self.subTest(case=case):
                planted = plant(changed)
                refused = self.authorize(again, recorded, ok=False, GITHUB_RUN_ID="4343")
                self.assertIn(f"{AUTHORIZATION_REF} {reason}", refused.stderr)
                self.assertIn("It is never changed, and nothing else is published for v0.3.0", refused.stderr)
                self.assertEqual(self.stored(), 1)
                self.assertTrue(self.release_for("v0.3.0")["draft"])
                self.assertEqual(self.fixture.refs()[AUTHORIZATION_REF], planted)
        self.assertNotEqual(planted, kept)

    def test_only_the_run_that_sealed_the_manifest_signs_it(self) -> None:
        prepared, _ = self.prepare("0.3.0")
        publish = self.publish(prepared, finalize=False)
        refused = self.authorize(prepared, publish, ok=False, GITHUB_RUN_ID="4300")
        self.assertIn("was sealed by workflow run 4242, not this run, 4300", refused.stderr)
        self.assertEqual(self.stored(), 0)

    def test_an_authorization_that_does_not_verify_is_never_handed_on(self) -> None:
        prepared, _ = self.prepare("0.3.0")
        publish = self.publish(prepared, finalize=False)
        checkout = self.handed_on(prepared, "authorize")
        work = checkout / "authorize-work"
        bundle = checkout / "build/release-authorized" / AUTHORIZATION_BUNDLE
        self.phase(checkout, "authorization", "find", "--bundle", str(bundle), "--predicate", str(work / "predicate.json"),
                   "--subjects", str(work / "subjects.txt"), "--files", str(work / "release-files"))
        bundle.parent.mkdir(parents=True, exist_ok=True)
        base = git(checkout, "rev-parse", "HEAD")
        cases = {
            # Signed for a workflow run of another repository.
            "another signer": (lambda: self.attest(work, base, {"repository": "ZayinSoftware/Other", "repositoryId": "1"}),
                               "does not verify"),
            # Signed for this repository, at another commit than the release manifest's base.
            "another commit": (lambda: self.attest(work, "0" * 40), "does not verify"),
        }
        for case, (signed, reason) in cases.items():
            with self.subTest(case=case):
                bundle.write_text(json.dumps(signed(), separators=(",", ":")) + "\n", encoding="utf-8")
                refused = self.phase(checkout, "authorization", "verify", "--bundle", str(bundle),
                                     "--files", str(work / "release-files"), ok=False)
                self.assertIn(reason, refused.stderr)
                self.assertEqual(self.output(checkout, "authorization_sha256"), "")
        self.assertTrue(self.release_for("v0.3.0")["draft"])
        self.assertNotIn(AUTHORIZATION_REF, self.fixture.refs())
        self.assertFalse(publish.joinpath("build/release-authorized").exists())

    def test_finalize_takes_the_authorization_only_as_authorize_handed_it_on(self) -> None:
        prepared, _ = self.prepare("0.3.0")
        publish = self.publish(prepared, finalize=False)
        self.authorize(prepared, publish)
        handed = self.authorized[publish]
        cases = {
            "another SHA-256": ({"AUTHORIZATION_SHA256": "0" * 64}, "is not the release authorization `authorize` verified and handed on"),
            "no SHA-256": ({"AUTHORIZATION_SHA256": ""}, "is not the release authorization `authorize` verified and handed on"),
            "another manifest": ({"AUTHORIZED_MANIFEST_SHA256": "0" * 64}, "handed on an authorization of another"),
        }
        for case, (env, reason) in cases.items():
            with self.subTest(case=case):
                refused = self.phase(publish, "finalize", ok=False, **{**handed, **env})
                self.assertIn(reason, refused.stderr)
        self.assertTrue(self.release_for("v0.3.0")["draft"])
        self.assertNotIn(AUTHORIZATION_REF, self.fixture.refs())

    def test_nothing_is_kept_or_published_without_the_rules_that_protect_the_kept_copy(self) -> None:
        self.fake.rulesets = [ruleset for ruleset in self.fake.rulesets
                              if "refs/heads/release-authorization/v*" not in ruleset["conditions"]["ref_name"]["include"]]
        prepared, _ = self.prepare("0.3.0")
        publish = self.publish(prepared, finalize=False)
        self.verify(prepared, publish)
        self.authorize(prepared, publish)
        refused = self.phase(publish, "finalize", ok=False)
        self.assertIn("No verified ruleset stops anyone but the release App creating refs/heads/release-authorization/v0.3.0", refused.stderr)
        self.assertIn("No verified ruleset that nobody may bypass stops anyone moving", refused.stderr)
        self.assertIn("No verified ruleset that nobody may bypass stops anyone deleting", refused.stderr)
        self.assertIn("Nothing was kept or published.", refused.stderr)
        self.assertNotIn(AUTHORIZATION_REF, self.fixture.refs())
        self.assertTrue(self.release_for("v0.3.0")["draft"])

    def test_a_release_with_a_file_too_large_for_a_push_is_published(self) -> None:
        # Signage's corresponding source is about 200 MB, and GitHub refuses a push with a file over
        # 100 MiB: 0.4.0 was signed, and then could not be kept or published. Such a file goes only on
        # the release, never into the kept copy (ADR 0020).
        def with_a_large_source(checkout: Path, out: Path, version: str, commit: str) -> Path:
            built = gate_bundle(checkout, out, version, commit)
            source = next(path for path in built.iterdir() if path.name.endswith("-corresponding-source.tar.gz"))
            with source.open("r+b") as handle:
                handle.truncate(PUSH_FILE_LIMIT + 1)
            with source.open("rb") as handle:
                digest = hashlib.file_digest(handle, "sha256").hexdigest()
            (out / f"{source.name}.sha256").write_text(f"{digest}  {source.name}\n", encoding="utf-8")
            metadata = next(path for path in built.iterdir() if path.name.endswith(".redistribution.json"))
            binding = json.loads(metadata.read_text())
            binding["correspondingSource"]["sha256"] = digest
            metadata.write_text(json.dumps(binding), encoding="utf-8")
            return built

        prepared, _ = self.prepare("0.3.0", bundle=with_a_large_source)
        self.publish(prepared)
        release = self.release_for("v0.3.0")
        self.assertFalse(release["draft"])
        source = next(name for name in ASSET_NAMES if name.endswith("-corresponding-source.tar.gz"))
        self.assertEqual(len(self.published_file("v0.3.0", source)), PUSH_FILE_LIMIT + 1)
        listed = git(self.fixture.origin, "ls-tree", "--name-only", self.fixture.refs()[AUTHORIZATION_REF]).splitlines()
        self.assertEqual(sorted(listed), sorted([RELEASE_MANIFEST, AUTHORIZATION_BUNDLE]))

    def test_a_refused_push_of_the_kept_copy_says_why(self) -> None:
        # Nothing is published, and the refusal names GitHub's reason in this tool's words: nothing else
        # of what GitHub answered is repeated.
        prepared, _ = self.prepare("0.3.0")
        publish = self.publish(prepared, finalize=False)
        self.verify(prepared, publish)
        self.authorize(prepared, publish)

        def on_push(change):
            def intercept(server: str, method: str, path: str):
                return change() if server == "web" and method == "POST" and path.endswith("/git-receive-pack") else None
            return intercept

        def refused_by_a_ruleset() -> None:
            # Added after `finalize` checked the rulesets: the push is what meets it.
            if all(ruleset["id"] != 8 for ruleset in self.fake.rulesets):
                self.fake.rulesets.append({**self.fake.rulesets[5], "id": 8, "name": "Another rule", "bypass_actors": []})

        rulesets, limit = list(self.fake.rulesets), self.fake.push_file_limit
        cases = {
            "a file too large": (lambda: setattr(self.fake, "push_file_limit", 100),
                                 ": GitHub refused the push, because a file in it is larger than GitHub takes in a push (GH001),"),
            "a ruleset": (refused_by_a_ruleset, ": GitHub refused the push, because a ruleset refused it (GH013),"),
            "no answer": (lambda: (500, {}, b"something GitHub said"),
                          " (the push failed, and GitHub gave no reason this tool knows),"),
        }
        for case, (change, why) in cases.items():
            with self.subTest(case=case):
                self.fake.intercept = on_push(change)
                refused = self.phase(publish, "finalize", ok=False)
                self.fake.intercept = None
                self.fake.rulesets, self.fake.push_file_limit = list(rulesets), limit
                self.assertIn(f"{AUTHORIZATION_REF} could not be created{why} so the authorization is not kept and nothing is "
                              "published.", refused.stderr)
                for theirs in ("Large files detected", "Repository rule violations", "Another rule", "something GitHub said"):
                    self.assertNotIn(theirs, refused.stdout + refused.stderr)
                self.assertNotIn(AUTHORIZATION_REF, self.fixture.refs())
                self.assertTrue(self.release_for("v0.3.0")["draft"])
        # With the reason gone, the same run's retry keeps it and publishes.
        self.phase(publish, "finalize")
        self.assertFalse(self.release_for("v0.3.0")["draft"])

    def kept_then_refused_publication(self) -> tuple[Path, Path, str]:
        """A run whose `finalize` kept the authorization, then could not publish: the release is still a
        draft, and the kept copy is the one this run's `finalize` made."""
        def refuse_publication(server: str, method: str, path: str):
            if server == "api" and method == "PATCH" and "/releases/" in path:
                return 500, {}, b"unavailable"
            return None

        prepared, _ = self.prepare("0.3.0")
        publish = self.publish(prepared, finalize=False)
        self.verify(prepared, publish)
        self.authorize(prepared, publish)
        self.fake.intercept = refuse_publication
        self.phase(publish, "finalize", ok=False)
        self.fake.intercept = None
        self.assertTrue(self.release_for("v0.3.0")["draft"])
        return prepared, publish, self.fixture.refs()[AUTHORIZATION_REF]

    def test_a_retry_publishes_nothing_once_the_kept_copy_is_no_longer_protected(self) -> None:
        # The copy is kept and the release is a draft; then its protection goes. A retry of `finalize`
        # finds the copy it kept, byte for byte, and still publishes nothing.
        _, publish, kept = self.kept_then_refused_publication()
        unprotected = {
            "its rulesets removed": lambda: setattr(self.fake, "rulesets", [
                ruleset for ruleset in self.fake.rulesets
                if "refs/heads/release-authorization/v*" not in ruleset["conditions"]["ref_name"]["include"]]),
            "its rules made bypassable": lambda: self.fake.change_ruleset(
                7, bypass_actors=[{"actor_id": 5, "actor_type": "RepositoryRole", "bypass_mode": "always"}]),
        }
        rulesets = json.loads(json.dumps(self.fake.rulesets))
        for case, remove in unprotected.items():
            with self.subTest(case=case):
                remove()
                refused = self.phase(publish, "finalize", ok=False)
                self.assertIn("refs/heads/release-authorization/v0.3.0", refused.stderr)
                self.assertIn("Nothing was kept or published.", refused.stderr)
                self.assertTrue(self.release_for("v0.3.0")["draft"])
                self.assertEqual(self.fixture.refs()[AUTHORIZATION_REF], kept)
                self.fake.rulesets = json.loads(json.dumps(rulesets))
        # With the protection a maintainer verified back as it was, the same retry publishes.
        self.phase(publish, "finalize")
        self.assertFalse(self.release_for("v0.3.0")["draft"])
        self.assertEqual(self.fixture.refs()[AUTHORIZATION_REF], kept)

    def test_a_kept_copy_with_history_is_never_trusted(self) -> None:
        # Exactly the files and bundle this run would keep, in an ordinary commit with a parent, where
        # the kept copy goes: it is not a copy this tool kept, so nothing is published or signed from it.
        prepared, publish, kept = self.kept_then_refused_publication()
        seed = self.fixture.seed
        git(seed, "fetch", "--quiet", str(self.fixture.origin), AUTHORIZATION_REF)
        tree = git(seed, "rev-parse", "FETCH_HEAD^{tree}")
        parented = git(seed, "commit-tree", tree, "-p", self.fixture.main(), "-m", "the same files, with history")
        git(seed, "push", "--quiet", "--force", str(self.fixture.origin), f"{parented}:{AUTHORIZATION_REF}")
        self.assertEqual(git(self.fixture.origin, "rev-parse", f"{AUTHORIZATION_REF}^{{tree}}"), tree)
        refused = self.phase(publish, "finalize", ok=False)
        self.assertIn("refs/heads/release-authorization/v0.3.0 is not one parentless commit", refused.stderr)
        self.assertTrue(self.release_for("v0.3.0")["draft"])
        self.assertEqual(self.fixture.refs()[AUTHORIZATION_REF], parented)
        refused = self.authorize(prepared, publish, ok=False)
        self.assertIn("is not one parentless commit", refused.stderr)
        self.assertEqual(self.stored(), 1)
        self.assertNotEqual(parented, kept)

    def test_a_creation_rule_anyone_else_may_bypass_is_never_trusted(self) -> None:
        # Another actor added to the creation rule's bypass list: GitHub shows the release App only that
        # it may still bypass it, and says the ruleset changed. Nothing is kept or published, and the
        # administrator's check names what is wrong.
        others = [{"actor_id": APP_ID, "actor_type": "Integration", "bypass_mode": "always"},
                  {"actor_id": 5, "actor_type": "RepositoryRole", "bypass_mode": "always"}]
        self.fake.change_ruleset(6, bypass_actors=others)
        prepared, _ = self.prepare("0.3.0")
        publish = self.publish(prepared, finalize=False)
        self.verify(prepared, publish)
        self.authorize(prepared, publish)
        refused = self.phase(publish, "finalize", ok=False)
        self.assertIn('Ruleset "Release authorizations: created by the release App" changed after a repository '
                      "administrator verified it.", refused.stderr)
        self.assertIn("No verified ruleset stops anyone but the release App creating", refused.stderr)
        self.assertNotIn(AUTHORIZATION_REF, self.fixture.refs())
        self.assertTrue(self.release_for("v0.3.0")["draft"])
        checked = self.verify_rulesets(ok=False)
        self.assertIn("No ruleset stops anyone but the release App creating refs/heads/release-authorization/v*",
                      checked.stderr)
        self.assertEqual(checked.stdout, "")

    def test_only_an_administrator_verifies_the_rulesets_and_finalize_needs_them(self) -> None:
        # GitHub writes the times for the administrator in their own time zone; the record holds UTC.
        record = json.loads(self.fixture.verified_rulesets)
        self.assertEqual(record, [{"id": 6, "updatedAt": "2026-01-01T00:00:00.000Z", "holds": ["creation"]},
                                  {"id": 7, "updatedAt": "2026-01-01T00:00:00.000Z", "holds": ["deletion", "update"]}])
        # A credential GitHub does not show who may bypass a ruleset verifies nothing.
        for token in (APP_TOKEN, READ_TOKEN):
            with self.subTest(token=token):
                checked = self.verify_rulesets(token, ok=False)
                self.assertIn("This credential is not shown who may bypass", checked.stderr)
                self.assertEqual(checked.stdout, "")
        # Rules anyone may move or delete the kept copy past are never verified.
        self.fake.change_ruleset(7, bypass_actors=[{"actor_id": APP_ID, "actor_type": "Integration", "bypass_mode": "always"}])
        checked = self.verify_rulesets(ok=False)
        self.assertIn("No ruleset that nobody may bypass stops anyone moving refs/heads/release-authorization/v*", checked.stderr)
        self.fake.change_ruleset(7, bypass_actors=[])
        self.assertIn('"holds":["deletion","update"]', self.verify_rulesets().stdout)

        prepared, _ = self.prepare("0.3.0")
        publish = self.publish(prepared, finalize=False)
        self.verify(prepared, publish)
        self.authorize(prepared, publish)
        unverified = {
            "no record": "",
            "not a record": "verified",
            "a record of no rulesets": "[]",
            "a record that names no moment": '[{"id":6,"updatedAt":"yesterday","holds":["creation"]}]',
            "a record of other kinds": '[{"id":6,"updatedAt":"2026-01-01T00:00:00.000Z","holds":["required_signatures"]}]',
        }
        for case, value in unverified.items():
            with self.subTest(case=case):
                refused = self.phase(publish, "finalize", ok=False, RELEASE_AUTHORIZATION_RULESETS=value)
                self.assertIn("No repository administrator has verified the rulesets that protect "
                              "refs/heads/release-authorization/v0.3.0", refused.stderr)
                self.assertIn("SIGNAGE_RELEASE_AUTHORIZATION_RULESETS", refused.stderr)
        # Ruleset 7 changed after the record the fixture took: verified again, the release publishes.
        refused = self.phase(publish, "finalize", ok=False)
        self.assertIn('Ruleset "Release authorizations never change" changed after a repository administrator verified it.',
                      refused.stderr)
        self.assertNotIn(AUTHORIZATION_REF, self.fixture.refs())
        self.assertTrue(self.release_for("v0.3.0")["draft"])
        self.fixture.verified_rulesets = self.verify_rulesets().stdout.strip()
        self.phase(publish, "finalize")
        self.assertFalse(self.release_for("v0.3.0")["draft"])

    def test_a_kept_copy_of_other_files_is_never_changed(self) -> None:
        prepared, _ = self.prepare("0.3.0")
        publish = self.publish(prepared, finalize=False)
        self.authorize(prepared, publish)
        # Someone else's commit where the kept copy goes, before `finalize` keeps it.
        seed = self.fixture.seed
        git(seed, "checkout", "--quiet", "--orphan", "other-authorization")
        git(seed, "rm", "-rfq", ".")
        (seed / RELEASE_MANIFEST).write_text("{}\n")
        git(seed, "add", RELEASE_MANIFEST)
        git(seed, "commit", "--quiet", "-m", "not a release authorization")
        git(seed, "push", "--quiet", str(self.fixture.origin), f"other-authorization:{AUTHORIZATION_REF}")
        planted = self.fixture.refs()[AUTHORIZATION_REF]
        refused = self.phase(publish, "finalize", ok=False)
        self.assertIn(f"{AUTHORIZATION_REF} keeps another release of v0.3.0", refused.stderr)
        self.assertEqual(self.fixture.refs()[AUTHORIZATION_REF], planted)
        self.assertTrue(self.release_for("v0.3.0")["draft"])

    # ---- versions come from releases, not main (ADR 0010) -------------------------------------------

    def test_releases_0_3_0_then_0_3_1_and_later_without_ever_writing_main(self) -> None:
        main = self.fixture.main()
        for version in ("0.3.0", "0.3.1", "0.4.0"):
            committed = self.release(version)
            self.assertEqual(git(self.fixture.origin, "rev-parse", f"{committed['commit']}^"), main)
            self.assertEqual(json.loads(git(self.fixture.origin, "show", f"v{version}:package.json"))["version"], version)
        # main is exactly where it was, still states the development version, and nothing followed:
        # no pull request, no branch but each version's release branch and kept authorization (the earlier
        # releases' branches were there before).
        self.assertEqual(self.fixture.main(), main)
        self.assertEqual(json.loads(git(self.fixture.origin, "show", "main:package.json"))["version"],
                         versions.DEVELOPMENT_VERSION)
        self.assertFalse(any("/pulls" in path for _, _, path in self.fake.writes))
        branches = sorted(ref for ref in self.fixture.refs() if ref.startswith("refs/heads/"))
        self.assertEqual(branches, sorted(["refs/heads/main", "refs/heads/release/v0.1.5", "refs/heads/release/v0.2.0",
                                           *(f"refs/heads/{kind}/v{version}"
                                             for kind in ("release", "release-authorization")
                                             for version in ("0.3.0", "0.3.1", "0.4.0"))]))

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


    # -----------------------------------------------------------------------------------------------
    # One release at a time, and the maintainer's record of unfinished versions (ADR 0016 decision 7)

    def plan_refused(self, version: str = "0.3.1") -> str:
        """`plan` of `version` in a fresh checkout of main, refused; what it said."""
        checkout = self.fixture.clone(f"plan-{len(self.outputs)}")
        return self.phase(checkout, "plan", ok=False, RELEASE_VERSION=version).stderr

    def authorized_but_unpublished(self) -> tuple[Path, Path]:
        """0.3.0 recorded and authorized, then its run stopped: its draft, tag and branch exist, and an
        authorization of it is in GitHub's attestation store that nothing keeps."""
        prepared, _ = self.prepare("0.3.0")
        publish = self.publish(prepared, finalize=False)
        self.verify(prepared, publish)
        self.authorize(prepared, publish)
        return prepared, publish

    def test_a_version_left_unfinished_stops_the_next_one(self) -> None:
        prepared, _ = self.prepare("0.3.0")
        self.publish(prepared, finalize=False)
        refused = self.plan_refused("0.3.1")
        self.assertIn("v0.3.0 is still unresolved: its tag or release branch exists, and it is neither finished nor "
                      f"recorded in {UNFINISHED}.", refused)
        self.assertIn('See docs/releasing.md, "One release at a time".', refused)
        # The earlier versions are finished: published, immutable, and their authorizations verify.
        self.assertNotIn("v0.2.0", refused)
        self.assertNotIn("v0.1.5", refused)
        # Nothing stops 0.3.0 itself being finished: a new run resumes it.
        self.phase(self.fixture.clone("plan-resume"), "plan")

        # Resolved in main's record, it no longer stops the next version, and it is spent.
        self.fixture.record("0.3.0 abandoned 2026-12-09 started by mistake")
        following, _ = self.prepare("0.3.1")
        self.publish(following, finalize=False)
        self.assertIn("v0.3.1", {name.rsplit("/", 1)[-1] for name in self.fixture.refs()})
        refused = self.plan_refused("0.3.0")
        self.assertIn(f"Version 0.3.0 was abandoned ({UNFINISHED}). The version is spent: release the next one.", refused)

    def test_a_published_release_finishes_its_version_only_when_its_authorization_verifies(self) -> None:
        earlier = self.release_for("v0.2.0")

        def refused_because(reason: str) -> None:
            said = self.plan_refused("0.3.0")
            self.assertIn("v0.2.0 is still unresolved", said)
            self.assertIn(f"v0.2.0's published release does not finish it: {reason}", said)

        def replace(name: str, data: bytes | None) -> bytes:
            kept = self.published_file("v0.2.0", name)
            self.fake.drop_asset(earlier, name)
            if data is not None:
                self.fake.put_asset(earlier, name, data)
            return kept

        earlier["immutable"] = False
        refused_because("it is not immutable")
        earlier["immutable"] = True
        bundle = replace(AUTHORIZATION_BUNDLE, None)
        refused_because(f"it does not carry one {RELEASE_MANIFEST} and one {AUTHORIZATION_BUNDLE}")
        # Another version's authorization, signed by the same workflow: it authorizes nothing of v0.2.0.
        self.fake.put_asset(earlier, AUTHORIZATION_BUNDLE, self.published_file("v0.1.5", AUTHORIZATION_BUNDLE))
        refused_because("The release authorization of v0.2.0 does not verify with Ekklesia's pinned verifier")
        replace(AUTHORIZATION_BUNDLE, bundle)
        self.fake.put_asset(earlier, "notes.txt", b"added by hand\n")
        refused_because(f"it holds other files than its {RELEASE_MANIFEST} names")
        self.fake.drop_asset(earlier, "notes.txt")
        notice = next(name for name in self.fake.asset_names(earlier) if name.endswith(".source-notice.txt"))
        original = replace(notice, b"another notice\n")
        refused_because(f"its {notice} is not the file its {RELEASE_MANIFEST} names")
        replace(notice, original)
        # As finalize left it, it finishes v0.2.0 again.
        self.phase(self.fixture.clone("plan-restored"), "plan")

    def test_a_published_release_finishes_its_version_only_where_an_installer_takes_it(self) -> None:
        # Finished is installable under Ekklesia's checks: the tag and the release branch both name the
        # commit the authorization names, whose only parent is its base, in main's history.
        commit, other = self.fixture.refs()["refs/tags/v0.2.0"], self.fixture.refs()["refs/tags/v0.1.5"]

        def refused_because(tag: str, reason: str) -> None:
            said = self.plan_refused("0.3.0")
            self.assertIn(f"{tag} is still unresolved", said)
            self.assertIn(f"{tag}'s published release does not finish it: {reason}", said)

        for ref in ("refs/tags/v0.2.0", "refs/heads/release/v0.2.0"):
            self.fake.git("update-ref", "-d", ref)
            refused_because("v0.2.0", f"{ref} does not exist, and an installer needs it at the release commit "
                                      f"{commit[:8]} its authorization names")
            self.fake.git("update-ref", ref, other)
            refused_because("v0.2.0", f"{ref} is at {other[:8]}, not the release commit {commit[:8]} its "
                                      "authorization names")
            self.fake.git("update-ref", ref, commit)

        # Signed for a base that is in main's history, but not the release commit's parent.
        root = git(self.fixture.seed, "rev-list", "--max-parents=0", "main")
        self.fixture.tag_release("0.2.5")
        self.fixture.push_release("0.2.5")
        self.fixture.finished("0.2.5", "1025", base=root)
        released = self.fixture.refs()["refs/tags/v0.2.5"]
        refused_because("v0.2.5", f"its release commit {released[:8]} does not have the base {root[:8]} its "
                                  "authorization names as its only parent")
        for ref in ("refs/tags/v0.2.5", "refs/heads/release/v0.2.5"):
            self.fake.git("update-ref", "-d", ref)

        # A release commit off a commit main never took.
        seed = self.fixture.seed
        git(seed, "checkout", "--quiet", "--detach", "main")
        git(seed, "commit", "--quiet", "--allow-empty", "-m", "feat: never merged")
        side = git(seed, "rev-parse", "HEAD")
        git(seed, "checkout", "--quiet", "main")
        self.fixture.tag_release("0.2.6", at=side)
        self.fixture.push_release("0.2.6")
        self.fixture.finished("0.2.6", "1026")
        refused_because("v0.2.6", f"its base {side[:8]} is not in main's history")
        for ref in ("refs/tags/v0.2.6", "refs/heads/release/v0.2.6"):
            self.fake.git("update-ref", "-d", ref)
        # As finalize left them, the earlier releases finish their versions again.
        self.phase(self.fixture.clone("plan-restored"), "plan")

    def test_a_record_main_breaks_after_record_stops_authorize_and_finalize(self) -> None:
        # `authorize` and `finalize` read main's record again. One they cannot read never reads as one
        # that does not list this version.
        prepared, _ = self.prepare("0.3.0")
        publish = self.publish(prepared, finalize=False)
        self.verify(prepared, publish)
        unreadable = f"{UNFINISHED} on main is not a record this run can read, so whether 0.3.0 is spent cannot be told"
        line = "0.3.0 abandoned 2026-13-40 started by mistake"
        self.fixture.record(line)
        said = self.authorize(prepared, publish, ok=False).stderr
        self.assertIn(unreadable, said)
        self.assertIn(f'{UNFINISHED} has "{line}", which is not "<version> abandoned <YYYY-MM-DD> <reason>".', said)
        self.assertIn(unreadable, self.phase(publish, "finalize", ok=False).stderr)
        self.fixture.commit_files({UNFINISHED: b"0.3.0 abandoned 2026-12-09 started by mistake \xff\n"})
        said = self.authorize(prepared, publish, ok=False).stderr
        self.assertIn(unreadable, said)
        self.assertIn(f"{UNFINISHED} is not UTF-8 text.", said)
        self.fixture.commit_files({UNFINISHED: None, f"{UNFINISHED}/0.3.0": b"0.3.0 abandoned 2026-12-09 started by mistake\n"})
        said = self.phase(publish, "finalize", ok=False).stderr
        self.assertIn(f"{UNFINISHED} on commit ", said)
        self.assertIn(" is not a regular file.", said)
        # Nothing was signed, kept or published.
        self.assertEqual(self.stored(), 0)
        self.assertNotIn(AUTHORIZATION_REF, self.fixture.refs())
        self.assertTrue(self.release_for("v0.3.0")["draft"])

    def test_the_record_must_be_readable(self) -> None:
        self.fixture.record("0.3.0 withdrawn 2026-12-09 it was deprecated")
        refused = self.plan_refused("0.3.0")
        self.assertIn(f'{UNFINISHED} has "0.3.0 withdrawn 2026-12-09 it was deprecated", which is not '
                      '"<version> abandoned <YYYY-MM-DD> <reason>".', refused)

    def test_record_checks_main_s_record_again_before_it_writes(self) -> None:
        # A rerun of `record` reads main's record as it is then: a version resolved since is spent.
        prepared, _ = self.prepare("0.3.0")
        publish = self.publish(prepared, finalize=False)
        self.fixture.record("0.3.0 abandoned 2026-12-09 started by mistake")
        writes = len(self.api_writes())
        refused = self.phase(publish, "record", ok=False)
        self.assertIn(f"Version 0.3.0 was abandoned ({UNFINISHED}). The version is spent", refused.stderr)
        self.assertEqual(len(self.api_writes()), writes)

    def test_an_authorized_version_is_never_abandoned(self) -> None:
        self.authorized_but_unpublished()
        self.fixture.record("0.3.0 abandoned 2026-12-09 started by mistake")
        # Nothing is kept yet, and `plan` cannot see a draft. `record` can: it finds the authorization in
        # GitHub's attestation store by the draft's files, and writes nothing.
        following, _ = self.prepare("0.3.1")
        recorded = self.handed_on(following, "record-next")
        refused = self.phase(recorded, "record", ok=False)
        self.assertIn(f"{UNFINISHED} records 0.3.0 as abandoned, but it has a release authorization, and an "
                      "authorized version is never abandoned", refused.stderr)
        self.assertIn("GitHub's attestation store holds one for a file on the draft release of v0.3.0.", refused.stderr)
        self.assertNotIn("refs/tags/v0.3.1", self.fixture.refs())

    def test_a_kept_authorization_is_never_abandoned(self) -> None:
        self.kept_then_refused_publication()
        self.fixture.record("0.3.0 abandoned 2026-12-09 started by mistake")
        refused = self.plan_refused("0.3.1")
        self.assertIn(f"{UNFINISHED} records 0.3.0 as abandoned, but it has a release authorization", refused)
        self.assertIn(f"{AUTHORIZATION_REF} keeps one.", refused)

    def test_an_unavailable_version_is_resolved_by_main_alone(self) -> None:
        prepared, publish = self.authorized_but_unpublished()
        manifest = (prepared / "build/release-prepared/assets" / RELEASE_MANIFEST).read_bytes()
        bundle = (publish / "build/release-authorized" / AUTHORIZATION_BUNDLE).read_bytes()
        bundle_path = ".github/release-authorizations/v0.3.0.sigstore.json"
        manifest_path = ".github/release-authorizations/v0.3.0.manifest.json"
        where = f"{UNFINISHED} records 0.3.0 as unavailable"
        self.fixture.record(f"0.3.0 unavailable 2026-12-09 sha256:{sha256(manifest)} its run can no longer finish it")
        self.assertIn(f"{where}, but main has no {bundle_path}", self.plan_refused())
        self.fixture.commit_files({bundle_path: bundle})
        self.assertIn(f"{where}, but main has no {manifest_path}", self.plan_refused())
        self.fixture.commit_files({manifest_path: manifest.replace(b"\n", b"\r\n")})
        self.assertIn(f"{where}, but {manifest_path} on main is not the release manifest it names", self.plan_refused())
        # Another version's authorization, over the right manifest, resolves nothing.
        self.fixture.commit_files({manifest_path: manifest, bundle_path: self.published_file("v0.2.0", AUTHORIZATION_BUNDLE)})
        refused = self.plan_refused()
        self.assertIn(f"{where}, but {bundle_path} does not verify over {manifest_path}, so it resolves nothing.", refused)
        self.assertIn("The release authorization of v0.3.0 does not verify with Ekklesia's pinned verifier", refused)

        # main's copies of the bundle and the manifest it signed resolve it, and the version is spent: no
        # run authorizes, keeps or publishes it.
        self.fixture.commit_files({bundle_path: bundle})
        spent = f"{UNFINISHED} on main records 0.3.0 as unavailable: the version is spent"
        self.assertIn(spent, self.authorize(prepared, publish, ok=False).stderr)
        self.assertIn(spent, self.phase(publish, "finalize", ok=False).stderr)
        self.assertIn(f"Version 0.3.0 is recorded unavailable ({UNFINISHED})", self.plan_refused("0.3.0"))
        self.assertNotIn(AUTHORIZATION_REF, self.fixture.refs())
        self.assertTrue(self.release_for("v0.3.0")["draft"])

        # The draft decides nothing: without it, the next version is released.
        draft = self.release_for("v0.3.0")
        self.fake.releases.pop(draft["id"])
        following, _ = self.prepare("0.3.1")
        self.publish(following, finalize=False)

        # A published release of a recorded version was not made by a release run.
        self.fake.releases[draft["id"]] = draft
        self.fake.publish(draft, {})
        self.assertIn(f"{where}, but a published release names v0.3.0.", self.plan_refused("0.3.1"))


    def abandon(self, version: str = "0.3.0", *, ok: bool = True, **env: str) -> subprocess.CompletedProcess:
        """`abandon`, the workflow's other path, in a fresh checkout of main with the release App's token."""
        checkout = self.fixture.clone(f"abandon-{len(self.outputs)}")
        return self.phase(checkout, "abandon", ok=ok, RELEASE_VERSION=version, **env)

    def test_abandon_deletes_only_the_drafts_of_a_version_main_s_record_resolves(self) -> None:
        prepared, _ = self.prepare("0.3.0")
        self.publish(prepared, finalize=False)
        traces = {ref: sha for ref, sha in self.fixture.refs().items() if ref.endswith("/v0.3.0")}
        writes = len(self.api_writes())
        self.assertIn('"v0.3.0" is not a release version', self.abandon("v0.3.0", ok=False).stderr)
        # Only a version main's record resolves, and only by a listed maintainer.
        self.assertIn(f"0.3.0 is not recorded in {UNFINISHED} on main. Record it there first",
                      self.abandon(ok=False).stderr)
        self.fixture.record("0.3.0 abandoned 2026-12-09 started by mistake")
        self.assertIn('triggered by "a-writer", who is not listed',
                      self.abandon(ok=False, RELEASE_TRIGGERING_ACTOR="a-writer").stderr)
        # It deletes, so it is never a dry run.
        self.assertIn("Abandon deletes the version's draft release, and a dry run changes nothing: run Abandon without Dry run.", self.abandon(ok=False, RELEASE_DRY_RUN="true").stderr)
        # Every line of the record must hold, not only this version's: no published release is abandoned.
        self.fixture.record("0.3.0 abandoned 2026-12-09 started by mistake", "0.2.0 abandoned 2026-12-09 by mistake")
        self.assertIn(f"{UNFINISHED} records 0.2.0 as abandoned, but a published release names v0.2.0.",
                      self.abandon(ok=False).stderr)
        self.assertEqual(len(self.api_writes()), writes)
        self.assertEqual(len(self.releases_of("v0.3.0")), 1)
        self.assertFalse(self.release_for("v0.2.0")["draft"])

        # Recorded, its draft goes, and nothing else: the tag and the release branch stay.
        self.fixture.record("0.3.0 abandoned 2026-12-09 started by mistake")
        said = self.abandon().stdout
        self.assertIn(f"v0.3.0 is recorded abandoned ({UNFINISHED}): 1 draft release deleted.", said)
        self.assertEqual(self.releases_of("v0.3.0"), [])
        self.assertEqual({ref: sha for ref, sha in self.fixture.refs().items() if ref.endswith("/v0.3.0")}, traces)
        self.assertEqual([write[1] for write in self.api_writes()[writes:]], ["DELETE"])
        # Run again, it has nothing left to delete. The version stays spent, and the next is released.
        self.assertIn("0 draft releases deleted", self.abandon().stdout)
        self.assertIn("Version 0.3.0 was abandoned", self.plan_refused("0.3.0"))
        following, _ = self.prepare("0.3.1")
        self.publish(following, finalize=False)

    def test_abandon_never_deletes_the_draft_of_an_authorized_version_recorded_abandoned(self) -> None:
        self.authorized_but_unpublished()
        self.fixture.record("0.3.0 abandoned 2026-12-09 started by mistake")
        writes = len(self.api_writes())
        refused = self.abandon(ok=False).stderr
        self.assertIn(f"{UNFINISHED} records 0.3.0 as abandoned, but it has a release authorization", refused)
        self.assertIn("GitHub's attestation store holds one for a file on the draft release of v0.3.0.", refused)
        self.assertEqual(len(self.api_writes()), writes)
        self.assertTrue(self.release_for("v0.3.0")["draft"])

    def test_abandon_deletes_an_unavailable_version_s_draft_once_main_holds_what_it_authorized(self) -> None:
        prepared, publish = self.authorized_but_unpublished()
        manifest = (prepared / "build/release-prepared/assets" / RELEASE_MANIFEST).read_bytes()
        bundle = (publish / "build/release-authorized" / AUTHORIZATION_BUNDLE).read_bytes()
        bundle_path = ".github/release-authorizations/v0.3.0.sigstore.json"
        manifest_path = ".github/release-authorizations/v0.3.0.manifest.json"
        line = f"0.3.0 unavailable 2026-12-09 sha256:{sha256(manifest)} its run can no longer finish it"
        # Until main holds the bundle and the manifest, the draft may hold the only copy: it stays.
        self.fixture.record(line)
        self.assertIn(f"{UNFINISHED} records 0.3.0 as unavailable, but main has no {bundle_path}",
                      self.abandon(ok=False).stderr)
        self.fixture.commit_files({bundle_path: bundle, manifest_path: manifest})
        self.fixture.record(line, "0.2.9 withdrawn 2026-12-09 it was deprecated")
        self.assertIn(f'{UNFINISHED} has "0.2.9 withdrawn 2026-12-09 it was deprecated", which is not',
                      self.abandon(ok=False).stderr)
        self.assertTrue(self.release_for("v0.3.0")["draft"])

        self.fixture.record(line)
        self.assertIn(f"v0.3.0 is recorded unavailable ({UNFINISHED}): 1 draft release deleted.", self.abandon().stdout)
        self.assertEqual(self.releases_of("v0.3.0"), [])
        self.assertIn("refs/tags/v0.3.0", self.fixture.refs())
        # main alone resolves it: the next version is released.
        following, _ = self.prepare("0.3.1")
        self.publish(following, finalize=False)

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
        self.client = release_github.GitHub("ZayinSoftware/Signage", self.fake.origin("api"), self.fake.origin("uploads"),
                                            self.fake.origin("web"), APP_TOKEN)

    def test_the_release_apps_token_cannot_read_the_attestation_store(self) -> None:
        # As GitHub answers a token that holds contents only; anyone may read a public repository's.
        with self.assertRaises(release_github.ServerError) as raised:
            release_github.api(self.client, "GET", f"/attestations/sha256:{'0' * 64}", accept_404=True)
        self.assertEqual(raised.exception.status, 403)
        self.assertIsNone(release_github.api(self.client.anonymous(), "GET", f"/attestations/sha256:{'0' * 64}",
                                             accept_404=True))

    def test_a_draft_keeps_its_tag_only_while_every_edit_names_it(self) -> None:
        draft = self.fake.add_release("v0.3.0")
        state = {"tag": "v0.3.0"}
        edit = lambda fields: release_github.api(self.client, "PATCH", f"/releases/{draft['id']}", fields)  # noqa: E731
        self.assertEqual(edit(release_tool.draft_edit(state, {"target_commitish": "main"}))["tag_name"], "v0.3.0")
        self.assertRegex(edit({"target_commitish": "main"})["tag_name"], "^untagged-")
        with self.assertRaises(release_github.ServerError):
            edit({"draft": False})
        self.assertEqual(edit(release_tool.draft_edit(state, {"draft": False}))["tag_name"], "v0.3.0")

    def test_a_rulesets_time_is_one_moment_whoever_reads_it(self) -> None:
        administrator = dataclasses.replace(self.client, token=ADMIN_TOKEN)
        times = [release_github.api(client, "GET", "/rulesets/6")["updated_at"] for client in (administrator, self.client)]
        self.assertEqual(times, ["2025-12-31T18:00:00.000-06:00", "2026-01-01T00:00:00.000Z"])
        self.assertEqual(*map(release_tool.moment_of, times))
        self.assertNotEqual(*map(release_tool.moment_of, ("2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.001Z")))
        for value in (None, 7, "", "yesterday", "2026-01-01T00:00:00.000"):  # the last names no time zone
            self.assertIsNone(release_tool.moment_of(value))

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
        self.assertEqual(str(raised.exception), "GET /repos/ZayinSoftware/Signage/releases failed with HTTP 500.")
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
        return ("ZayinSoftware/Signage", self.fake.origin("api"), self.fake.origin("uploads"), self.fake.origin("web"))

    def test_an_anonymous_download_must_start_on_this_github(self) -> None:
        with self.assertRaises(release_github.ServerError) as raised:
            release_github.anonymous_bytes(self.client, "https://elsewhere.invalid/file")
        self.assertIn("is not a download from this GitHub", str(raised.exception))



class UnfinishedReleasesTest(unittest.TestCase):
    """The maintainer's record of unfinished versions, as `release.py` reads it (ADR 0016 decision 7)."""

    def test_each_resolution_is_read(self) -> None:
        records, problems = release_tool.unfinished_releases(
            "# a comment\n0.3.0 abandoned 2026-12-09 started by mistake\n\n"
            f"0.3.1  unavailable 2026-12-10 sha256:{'a' * 64}  its run is gone # and a note\n")
        self.assertEqual(problems, [])
        self.assertEqual([(entry.version, entry.resolution, entry.date, entry.reason, entry.manifest_sha256) for entry in records],
                         [("0.3.0", "abandoned", "2026-12-09", "started by mistake", None),
                          ("0.3.1", "unavailable", "2026-12-10", "its run is gone", "a" * 64)])

    def test_a_line_it_cannot_read_resolves_nothing(self) -> None:
        for line in ("0.3.0 abandoned", "0.3.0 abandoned 2026-12-09", "0.3.0 withdrawn 2026-12-09 deprecated",
                     "v0.3.0 abandoned 2026-12-09 started by mistake", "0.3 abandoned 2026-12-09 started by mistake",
                     "0.3.0 abandoned 2026-13-40 started by mistake", "0.3.0 abandoned 09-12-2026 started by mistake",
                     "0.3.0 unavailable 2026-12-09 its run is gone", f"0.3.0 unavailable 2026-12-09 sha256:{'A' * 64} gone",
                     f"0.3.0 unavailable 2026-12-09 sha256:{'a' * 63} gone", f"0.3.0 unavailable 2026-12-09 sha256:{'a' * 64}"):
            with self.subTest(line=line):
                records, problems = release_tool.unfinished_releases(line + "\n")
                self.assertEqual(records, [])
                self.assertEqual(len(problems), 1)
                self.assertIn(f'has "{line}", which is not', problems[0])

    def test_a_version_is_listed_once(self) -> None:
        records, problems = release_tool.unfinished_releases(
            "0.3.0 abandoned 2026-12-09 started by mistake\n0.3.0 abandoned 2026-12-10 again\n")
        self.assertEqual([entry.date for entry in records], ["2026-12-09"])
        self.assertEqual(problems, [f"{UNFINISHED} lists 0.3.0 twice."])

    def test_main_s_own_record_holds_together(self) -> None:
        # Every line is one the release reads, and an `unavailable` one comes with the release manifest it
        # names and an authorization of exactly that manifest and its files. The release verifies the
        # signature as well, with Ekklesia's pinned verifier, on every run.
        records, problems = release_tool.unfinished_releases((ROOT / UNFINISHED).read_text(encoding="utf-8"))
        self.assertEqual(problems, [])
        expected = set()
        for entry in records:
            if entry.resolution != "unavailable":
                continue
            with self.subTest(version=entry.version):
                paths = release_tool.recorded_manifest_path(entry.version), release_tool.recorded_bundle_path(entry.version)
                expected.update(paths)
                manifest, bundle = ((ROOT / path).read_bytes() for path in paths)
                self.assertEqual(sha256(manifest), entry.manifest_sha256)
                described = release_tool.parse_manifest(manifest)
                self.assertEqual(described["version"], entry.version)
                claim = release_tool.claim_of(Ekklesia, bundle, entry.version, "main")
                self.assertIsNotNone(claim)
                self.assertEqual(claim.manifest_sha256, entry.manifest_sha256)
                self.assertEqual(claim.assets, {asset["name"]: asset["sha256"] for asset in described["assets"]})
        kept = ROOT / release_tool.RECORDED_AUTHORIZATIONS
        self.assertEqual({str(path.relative_to(ROOT)) for path in kept.iterdir()} if kept.is_dir() else set(), expected)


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
