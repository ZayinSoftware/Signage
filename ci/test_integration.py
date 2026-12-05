#!/usr/bin/env python3
"""How ci/integration.sh decides the release a Core branch is tested as, with no Docker.

The real script runs in a copy of this repository's layout, against a local platform repository and
a fetched-platform stand-in whose smoke only reports the version it was handed.
"""

from __future__ import annotations

import hashlib
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path


HERE = Path(__file__).resolve().parent
ARCHIVE = "signage-0.0.0-development-linux-x64-glibc.tar.gz"


def git(*args: str, cwd: Path) -> None:
    subprocess.run(
        ["git", "-c", "user.name=test", "-c", "user.email=test@example.invalid", *args],
        cwd=cwd,
        check=True,
        capture_output=True,
    )


class BranchVersionTest(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        work = Path(self.temporary.name)

        # The platform repository the pin names: its release tags are what `git ls-remote` reads.
        self.repository = work / "platform-repository"
        self.repository.mkdir()
        git("init", "--quiet", "--initial-branch=main", cwd=self.repository)
        git("commit", "--quiet", "--allow-empty", "--message=platform", cwd=self.repository)

        self.root = work / "signage"
        (self.root / "ci").mkdir(parents=True)
        shutil.copy(HERE / "integration.sh", self.root / "ci" / "integration.sh")
        (self.root / "ci" / "display-scenarios").write_text("two-pages\n")
        (self.root / "ci" / "platform-main.env").write_text(
            f"EKKLESIA_PLATFORM_REPOSITORY={self.repository}\n"
            "EKKLESIA_PLATFORM_REF=refs/heads/main\n"
            f"EKKLESIA_PLATFORM_COMMIT={'a' * 40}\n"
        )

        release = self.root / "build" / "module-package"
        release.mkdir(parents=True)
        (release / ARCHIVE).write_bytes(b"package")
        digest = hashlib.sha256(b"package").hexdigest()
        (release / f"{ARCHIVE}.sha256").write_text(f"{digest}  {ARCHIVE}\n")

        # The fetched platform: no Git history, as ci/fetch-platform.sh leaves it.
        self.platform = self.root / "build" / "platform"
        (self.platform / "scripts").mkdir(parents=True)
        (self.platform / ".github").mkdir()
        (self.platform / "scripts" / "smoke-deploy.sh").write_text(
            'echo "smoke platform version: ${EKKLESIA_SMOKE_PLATFORM_VERSION}"\n'
        )
        self.platform_version("0.2.0-development")

    def platform_version(self, version: str) -> None:
        (self.platform / "package.json").write_text(
            f'{{\n  "name": "ekklesia",\n  "version": "{version}",\n  "private": true\n}}\n'
        )

    def earlier_releases(self, *versions: str) -> None:
        (self.platform / ".github" / "earlier-releases.txt").write_text(
            "# Releases published before this repository moved to GitHub, one version a line.\n"
            + "".join(f"{version}\n" for version in versions)
        )

    def tag(self, version: str) -> None:
        git("tag", f"v{version}", cwd=self.repository)

    def run_integration(self) -> subprocess.CompletedProcess[str]:
        environment = {
            key: value for key, value in os.environ.items() if not key.startswith("EKKLESIA_")
        }
        environment["EKKLESIA_PLATFORM_PIN"] = "ci/platform-main.env"
        return subprocess.run(
            ["bash", "ci/integration.sh"],
            cwd=self.root,
            env=environment,
            capture_output=True,
            text=True,
        )

    def version_tested(self) -> str:
        result = self.run_integration()
        self.assertEqual(result.returncode, 0, result.stderr)
        line = [entry for entry in result.stdout.splitlines() if entry.startswith("smoke platform")]
        self.assertEqual(len(line), 1, result.stdout)
        return line[0].removeprefix("smoke platform version: ")

    def test_a_release_made_before_the_move_to_github_counts_with_no_tag(self) -> None:
        self.earlier_releases("0.2.10")
        self.assertEqual(self.version_tested(), "0.2.11")

    def test_a_tag_and_an_earlier_release_are_read_together(self) -> None:
        self.earlier_releases("0.2.10")
        self.tag("0.2.11")
        self.assertEqual(self.version_tested(), "0.2.12")

    def test_tags_alone_still_decide_it(self) -> None:
        self.tag("0.2.10")
        self.assertEqual(self.version_tested(), "0.2.11")

    def test_a_new_line_with_no_release_is_its_first(self) -> None:
        self.earlier_releases("0.2.10")
        self.platform_version("0.3.0-development")
        self.assertEqual(self.version_tested(), "0.3.0")

    def test_with_no_release_anywhere_it_refuses_to_guess(self) -> None:
        result = self.run_integration()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("cannot determine the platform's next release version", result.stderr)
        self.assertNotIn("smoke platform version", result.stdout)


if __name__ == "__main__":
    unittest.main()
