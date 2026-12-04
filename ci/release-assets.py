#!/usr/bin/env python3
"""Validate one Signage release bundle: the Module Package pair, and the six files a release holds.

Read-only and offline. `ci/release.py` (the `Release Signage` workflow) uses these checks before it
seals a release, and is the only thing that publishes one."""

from __future__ import annotations

import hashlib
import json
import os
import re
import sys
import tarfile
from pathlib import Path


ARCHIVE = re.compile(r"^signage-(\d+\.\d+\.\d+)-linux-x64-glibc\.tar\.gz$")


class Refused(Exception):
    """The release does not meet a condition that must fail closed."""


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def package_metadata(archive: Path) -> dict:
    try:
        with tarfile.open(archive, "r:gz") as bundle:
            member = next(
                entry for entry in bundle.getmembers()
                if entry.name == "signage/ekklesia.package.json" and entry.isfile()
            )
            extracted = bundle.extractfile(member)
            if extracted is None:
                raise KeyError(member.name)
            return json.loads(extracted.read())
    except (KeyError, StopIteration, tarfile.TarError, json.JSONDecodeError) as error:
        raise Refused(f"cannot read signage/ekklesia.package.json from {archive.name}") from error


def package_pair(directory: Path, tag: str, revision: str) -> list[Path]:
    archives = [path for path in directory.iterdir() if path.is_file() and ARCHIVE.fullmatch(path.name)]
    if len(archives) != 1:
        raise Refused(f"expected one Signage Module Package, found {len(archives)}")

    package = archives[0]
    match = ARCHIVE.fullmatch(package.name)
    assert match is not None
    version = match.group(1)
    if tag != f"v{version}":
        raise Refused(f"tag {tag} does not match package version {version}")
    if not re.fullmatch(r"[0-9a-f]{40}", revision):
        raise Refused("release revision is not a full Git object ID")

    checksum = directory / f"{package.name}.sha256"
    expected = [package, checksum]
    missing = [path.name for path in expected if not path.is_file()]
    if missing:
        raise Refused(f"Module Package pair is incomplete; missing={missing}")
    package_digest = sha256(package)
    checksum_line = checksum.read_text(encoding="utf-8")
    wanted_line = f"{package_digest}  {package.name}\n"
    if checksum_line != wanted_line:
        raise Refused(f"{checksum.name} does not match {package.name}")
    built_digest = os.environ.get("EXPECTED_PACKAGE_SHA256")
    if built_digest is not None and built_digest != package_digest:
        raise Refused("selected Module Package differs from the package job's bytes")
    metadata = package_metadata(package)
    if metadata.get("module") != {"id": "signage", "version": version}:
        raise Refused("package metadata does not identify the expected Signage version")
    if metadata.get("provenance", {}).get("revision") != revision:
        raise Refused("package provenance revision does not match the tag commit")

    return expected


def expected_paths(directory: Path, tag: str, revision: str) -> list[Path]:
    package, checksum = package_pair(directory, tag, revision)
    package_digest = sha256(package)
    match = ARCHIVE.fullmatch(package.name)
    assert match is not None
    version = match.group(1)
    source = directory / f"signage-{version}-linux-x64-glibc-corresponding-source.tar.gz"
    source_checksum = directory / f"{source.name}.sha256"
    redistribution = directory / f"signage-{version}-linux-x64-glibc.redistribution.json"
    notice = directory / f"signage-{version}-linux-x64-glibc.source-notice.txt"
    expected = [package, checksum, source, source_checksum, redistribution, notice]

    missing = [path.name for path in expected if not path.is_file()]
    extras = sorted(path.name for path in directory.iterdir() if path.is_file() and path not in expected)
    if missing or extras:
        raise Refused(f"release bundle differs from the six required files; missing={missing}, extra={extras}")

    source_line = source_checksum.read_text(encoding="utf-8")
    wanted_source_line = f"{sha256(source)}  {source.name}\n"
    if source_line != wanted_source_line:
        raise Refused(f"{source_checksum.name} does not match {source.name}")

    binding = json.loads(redistribution.read_text(encoding="utf-8"))
    package_binding = binding.get("package", {})
    if package_binding.get("file") != package.name or package_binding.get("sha256") != package_digest:
        raise Refused("redistribution metadata does not bind the selected Module Package")
    corresponding = binding.get("correspondingSource", {})
    if corresponding.get("file") != source.name or corresponding.get("sha256") != sha256(source):
        raise Refused("redistribution metadata does not bind the selected corresponding source")

    return expected


def main(argv: list[str]) -> int:
    try:
        if len(argv) != 4 or argv[0] not in {"verify-package", "verify"}:
            raise Refused("usage: release-assets.py (verify-package|verify) DIRECTORY TAG REVISION")
        command, directory, tag, revision = argv
        selected = (package_pair(Path(directory), tag, revision)
                    if command == "verify-package"
                    else expected_paths(Path(directory), tag, revision))
        for path in selected:
            print(path)
        return 0
    except (OSError, json.JSONDecodeError, Refused) as error:
        print(f"release-assets: REFUSED: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
