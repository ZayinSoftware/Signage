#!/usr/bin/env python3
"""Release bundle selection tests. Publishing is ci/release.py's, tested in ci/test_release.py."""

from __future__ import annotations

import hashlib
import importlib.util
import io
import json
import os
import shutil
import subprocess
import tarfile
import tempfile
import unittest
from pathlib import Path
from unittest import mock


HERE = Path(__file__).resolve().parent
SPEC = importlib.util.spec_from_file_location("release_assets", HERE / "release-assets.py")
assert SPEC is not None and SPEC.loader is not None
release_assets = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(release_assets)

VERSION = "1.2.3"
REVISION = "a" * 40


def digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def release_bundle(directory: Path) -> list[Path]:
    package = directory / f"signage-{VERSION}-linux-x64-glibc.tar.gz"
    metadata = json.dumps({
        "module": {"id": "signage", "version": VERSION},
        "provenance": {"revision": REVISION},
    }).encode()
    with tarfile.open(package, "w:gz") as archive:
        member = tarfile.TarInfo("signage/ekklesia.package.json")
        member.size = len(metadata)
        archive.addfile(member, io.BytesIO(metadata))

    checksum = directory / f"{package.name}.sha256"
    checksum.write_text(f"{release_assets.sha256(package)}  {package.name}\n", encoding="utf-8")
    source = directory / f"signage-{VERSION}-linux-x64-glibc-corresponding-source.tar.gz"
    source.write_bytes(b"corresponding source")
    source_checksum = directory / f"{source.name}.sha256"
    source_checksum.write_text(f"{release_assets.sha256(source)}  {source.name}\n", encoding="utf-8")
    redistribution = directory / f"signage-{VERSION}-linux-x64-glibc.redistribution.json"
    redistribution.write_text(json.dumps({
        "package": {"file": package.name, "sha256": release_assets.sha256(package)},
        "correspondingSource": {"file": source.name, "sha256": release_assets.sha256(source)},
    }), encoding="utf-8")
    notice = directory / f"signage-{VERSION}-linux-x64-glibc.source-notice.txt"
    notice.write_text("source notice\n", encoding="utf-8")
    return [package, checksum, source, source_checksum, redistribution, notice]


class ReleaseAssetsTest(unittest.TestCase):
    def test_selects_only_the_complete_bound_bundle(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            expected = release_bundle(directory)
            self.assertEqual(release_assets.expected_paths(directory, f"v{VERSION}", REVISION), expected)

            (directory / "unexpected.txt").write_text("no", encoding="utf-8")
            with self.assertRaisesRegex(release_assets.Refused, "six required files"):
                release_assets.expected_paths(directory, f"v{VERSION}", REVISION)

    def test_refuses_wrong_tag_revision_and_checksum(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            paths = release_bundle(directory)
            with self.assertRaisesRegex(release_assets.Refused, "tag"):
                release_assets.expected_paths(directory, "v9.9.9", REVISION)
            with self.assertRaisesRegex(release_assets.Refused, "provenance"):
                release_assets.expected_paths(directory, f"v{VERSION}", "b" * 40)
            with mock.patch.dict(os.environ, {"EXPECTED_PACKAGE_SHA256": "0" * 64}):
                with self.assertRaisesRegex(release_assets.Refused, "package job's bytes"):
                    release_assets.expected_paths(directory, f"v{VERSION}", REVISION)
            paths[1].write_text(f"{'0' * 64}  {paths[0].name}\n", encoding="utf-8")
            with self.assertRaisesRegex(release_assets.Refused, "does not match"):
                release_assets.expected_paths(directory, f"v{VERSION}", REVISION)


ACQUIRE_WITHOUT_A_NETWORK = """
import { acquireCorrespondingSources } from "@ekklesia/module-pack";
const [recipesDirectory, cacheDirectory, name, version] = process.argv.slice(1);
const fetch = async (origin) => { throw new Error(`asked for ${origin}`); };
console.log(JSON.stringify(
  await acquireCorrespondingSources({ cacheDirectory, fetch, recipes: [{ name, version }], recipesDirectory }),
));
"""


class MovedSourcesTest(unittest.TestCase):
    """ci/moved-sources.sh against the recipe a release uses: module-pack takes the file from the cache."""

    PACKAGE = "@img/sharp-libvips-linux-x64"
    VERSION = "1.3.4"

    def acquire(self, recipes: Path, cache: Path) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            ["node", "--input-type=module", "-e", ACQUIRE_WITHOUT_A_NETWORK,
             str(recipes), str(cache), self.PACKAGE, self.VERSION],
            cwd=HERE.parent, stdin=subprocess.DEVNULL, capture_output=True, text=True, check=False,
        )

    def test_libimagequant_is_the_recorded_file_though_its_tag_moved(self) -> None:
        recorded = HERE.parent / "node_modules/@ekklesia/module-pack/corresponding-sources"
        with tempfile.TemporaryDirectory() as temporary:
            recipes, cache = Path(temporary) / "recipes", Path(temporary) / "cache"
            directory = recipes / self.PACKAGE / self.VERSION
            shutil.copytree(recorded / self.PACKAGE / self.VERSION, directory)
            recipe = json.loads((directory / "recipe.json").read_text(encoding="utf-8"))
            recipe["components"] = [one for one in recipe["components"] if one["name"] == "libimagequant"]
            self.assertEqual(len(recipe["components"]), 1)
            (directory / "recipe.json").write_text(json.dumps(recipe), encoding="utf-8")

            without = self.acquire(recipes, cache)
            self.assertNotEqual(without.returncode, 0)
            self.assertIn("CORRESPONDING_SOURCE_ACQUISITION_FAILED", without.stderr)

            subprocess.run(["bash", str(HERE / "moved-sources.sh"), str(cache)], check=True,
                           stdin=subprocess.DEVNULL, capture_output=True)
            acquired = self.acquire(recipes, cache)
            self.assertEqual(acquired.returncode, 0, acquired.stderr)
            self.assertEqual(json.loads(acquired.stdout), {"bytes": 45792, "fetched": 0, "files": 1})


if __name__ == "__main__":
    unittest.main()
