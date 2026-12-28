#!/usr/bin/env bash
# Puts recorded source files whose address now serves something else into the cache that
# `ekklesia-corresponding-source acquire` fills, so that it does not have to download them.
#
#   bash ci/moved-sources.sh <cache directory>
#
# A release carries the source of the native libraries sharp was built from. Ekklesia's module-pack
# records each source file by address, size and SHA-256, and refuses anything else. When a project moves
# a tag, the address serves another file, and the recorded one, which is still what was compiled, has to
# come from somewhere else. Nothing here loosens that: this script checks the SHA-256, and `acquire` and
# `build` check the size and the SHA-256 again, whatever the cache holds.
#
# Remove an entry, and this script with the last one, once the module-pack Signage builds with gets the
# file by itself (Ekklesia #408).
set -euo pipefail

cache="${1:?usage: moved-sources.sh <cache directory>}"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# from_commit <repository> <commit> <folder inside the archive> <SHA-256>: the archive GitHub served for
# a tag while the tag named that commit, made again byte for byte.
from_commit() {
  local repository="$1" commit="$2" folder="$3" expected="$4"
  local source="$work/source" archive="$work/archive.tar.gz"
  rm -rf "$source"
  git init --quiet "$source"
  git -C "$source" fetch --quiet --depth 1 "$repository" "$commit"
  git -C "$source" -c tar.tar.gz.command="gzip -cn" archive --format=tar.gz --prefix="$folder/" "$commit" >"$archive"
  if ! printf '%s  %s\n' "$expected" "$archive" | sha256sum --check --status; then
    echo "moved-sources: $folder made from $commit is not the recorded file" >&2
    exit 1
  fi
  mkdir -p "$cache/sha256"
  mv "$archive" "$cache/sha256/$expected"
  echo "moved-sources: $folder is the recorded file, made from $commit"
}

# libimagequant moved v2.4.1 on 2026-11-24, after sharp-libvips 1.3.4 was built from it.
from_commit https://github.com/lovell/libimagequant ce5fdeb1ccd9db288950faa21fd09c42c0a59bbb \
  libimagequant-2.4.1 47d2a84b7b1052975c9d50a3d4e3cacbf57b43d84a4c3131210848ead9964dfb
