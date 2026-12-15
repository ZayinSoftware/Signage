"""Signage's release version: what a requested version must be, and the one edit that sets it.

Pure of the network: `ci/release.py` decides *whether* a release may happen, this module decides *what
a version is* and *which files carry it*. Modelled on Ekklesia's `scripts/release-version.ts`
(platform ADR 0070), for Signage's own, independent version.

A release version is `MAJOR.MINOR.PATCH`, nothing else: no `v` prefix, no pre-release suffix, no
build metadata. Released versions come only from release tags, published releases, and the releases
made before the move to GitHub that `.github/earlier-releases.txt` lists (ADR 0010).
`main` states `DEVELOPMENT_VERSION` in every versioned file and never a release; the release workflow
writes the exact version into the release commit only, and nothing is written to `main`.
"""

from __future__ import annotations

import json
import re
import sys
from dataclasses import dataclass
from pathlib import Path

VERSION = re.compile(r"^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$")

# What `main` states between releases: valid SemVer, so pnpm and every manifest validator accept it, and
# never a release. Nothing compares Signage's own version against a range, so it names no line and never
# changes. A development build's revision is its Module Package's recorded source revision.
DEVELOPMENT_VERSION = "0.0.0-development"

# The only files a release edits, and exactly what it edits in each: the version, and nothing else.
# `pnpm-lock.yaml` records no version of Signage itself, so it never changes.
PACKAGE_JSON = "package.json"
MODULE_MANIFEST = "ekklesia.module.json"
VERSION_CONSTANT = "src/shared/version.ts"
VERSION_FILES = (PACKAGE_JSON, MODULE_MANIFEST, VERSION_CONSTANT)

_JSON_VERSION_LINE = re.compile(r'^  "version": "([^"]*)",$', re.MULTILINE)
_CONSTANT_LINE = re.compile(r'^export const SIGNAGE_VERSION = "([^"]*)";$', re.MULTILINE)


class VersionError(Exception):
    """A version or a versioned file is not what a release requires."""


def parse(value: str) -> tuple[int, int, int] | None:
    match = VERSION.fullmatch(value) if isinstance(value, str) else None
    return tuple(int(part) for part in match.groups()) if match else None  # type: ignore[return-value]


def render(parts: tuple[int, int, int]) -> str:
    return ".".join(str(part) for part in parts)


def highest(values) -> str | None:
    parsed = [parse(value) for value in values]
    valid = [value for value in parsed if value is not None]
    return render(max(valid)) if valid else None


def next_versions(current: str) -> dict[str, str]:
    """The three versions that may follow `current`: the next patch, minor, and major."""
    major, minor, patch = parse(current)  # type: ignore[misc]
    return {
        "patch": render((major, minor, patch + 1)),
        "minor": render((major, minor + 1, 0)),
        "major": render((major + 1, 0, 0)),
    }


def requested_version_problems(version: str, known: list[str]) -> list[str]:
    """What is wrong with `version`, or nothing.

    `known` is every released version: each release tag (without its `v`) and each published release,
    never `main`'s files. The requested version must be the next patch, minor, or major after the
    highest of them, so a downgrade, a reuse, and a typo that skips ahead (0.30.0 for 0.3.0) are all
    refused rather than published.
    """
    if parse(version) is None:
        return [f'"{version}" is not a release version. Use MAJOR.MINOR.PATCH, such as 0.3.0: no "v", no suffix.']
    top = highest(known)
    if top is None:
        return []
    if version in known:
        return [f"Version {version} already exists. A version is never reused."]
    allowed = next_versions(top)
    if version not in allowed.values():
        return [
            f"Version {version} does not follow {top}, the highest version that exists. Use the next "
            f"patch ({allowed['patch']}), minor ({allowed['minor']}), or major ({allowed['major']})."
        ]
    return []


@dataclass(frozen=True)
class Edit:
    path: str
    before: str
    after: str


def _replace_once(text: str, pattern: re.Pattern[str], version: str, path: str) -> tuple[str, str]:
    matches = list(pattern.finditer(text))
    if len(matches) != 1:
        raise VersionError(f"{path} must state its version on exactly one line; found {len(matches)}.")
    match = matches[0]
    before = match.group(1)
    replaced = text[: match.start(1)] + version + text[match.end(1) :]
    return replaced, before


def edited(path: str, text: str, version: str) -> tuple[str, str]:
    """`text` of `path` with its version set to `version`, and the version it had. Only the version line
    changes; formatting, key order, and every other byte stay as they were."""
    if parse(version) is None and version != DEVELOPMENT_VERSION:
        raise VersionError(f'"{version}" is not a release version.')
    if path in (PACKAGE_JSON, MODULE_MANIFEST):
        replaced, before = _replace_once(text, _JSON_VERSION_LINE, version, path)
        if json.loads(replaced).get("version") != version:
            raise VersionError(f"{path}'s top-level version is not the line that was edited.")
        return replaced, before
    if path == VERSION_CONSTANT:
        return _replace_once(text, _CONSTANT_LINE, version, path)
    raise VersionError(f"{path} is not a versioned file.")


def apply(root: Path, version: str) -> list[Edit]:
    """Sets `version` in every versioned file under `root` (a checkout). Returns what changed."""
    edits: list[Edit] = []
    for path in VERSION_FILES:
        file = root / path
        text = file.read_text(encoding="utf-8")
        replaced, before = edited(path, text, version)
        if replaced != text:
            file.write_text(replaced, encoding="utf-8")
        edits.append(Edit(path, before, version))
    return edits


def stated_versions(read) -> dict[str, str | None]:
    """The version each versioned file states, read through `read(path) -> text`."""
    stated: dict[str, str | None] = {}
    for path in VERSION_FILES:
        try:
            text = read(path)
        except (OSError, KeyError):
            stated[path] = None
            continue
        if path in (PACKAGE_JSON, MODULE_MANIFEST):
            try:
                value = json.loads(text).get("version")
            except json.JSONDecodeError:
                value = None
            stated[path] = value if isinstance(value, str) else None
        else:
            match = _CONSTANT_LINE.search(text)
            stated[path] = match.group(1) if match else None
    return stated


def tree_problems(read, version: str) -> list[str]:
    """Every versioned file disagreeing with `version`, read through `read(path) -> text`."""
    return [
        f"{path} says {stated if stated is not None else 'nothing readable'}, not {version}."
        for path, stated in stated_versions(read).items()
        if stated != version
    ]


def main(argv: list[str]) -> int:
    """`set VERSION`: the release edit in this checkout, for CI's proof that the suite passes at a release
    version (`.github/workflows/ci.yml`), or `set 0.0.0-development` to restore main's. Releases
    themselves never edit a checkout, and nothing is ever committed to main by them."""
    if len(argv) != 2 or argv[0] != "set":
        print("usage: release_version.py set VERSION", file=sys.stderr)
        return 1
    try:
        for edit in apply(Path.cwd(), argv[1]):
            print(f"{edit.path}: {edit.before} -> {edit.after}")
    except (OSError, VersionError) as error:
        print(f"release_version: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
