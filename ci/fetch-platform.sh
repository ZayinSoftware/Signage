#!/usr/bin/env bash
# Fetches the exact Ekklesia source revision Signage's external-package integration runs against.
# The checkout is always by full SHA. A tag's ref is fetched and must resolve to the pinned commit
# (a tag never moves); a branch moves, so its pinned commit is fetched by its own id.
#
#   bash ci/fetch-platform.sh                                       ci/platform.env (the minimum)
#   EKKLESIA_PLATFORM_PIN=ci/platform-main.env bash ci/fetch-platform.sh   Core main
set -Eeuo pipefail

root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
out="$root/build/platform"

fail() {
  echo "fetch-platform: $*" >&2
  exit 1
}

(($# == 0)) || fail "this command takes no arguments."
pin_file="$root/${EKKLESIA_PLATFORM_PIN:-ci/platform.env}"
[[ "${EKKLESIA_PLATFORM_PIN:-ci/platform.env}" =~ ^ci/platform(-[a-z0-9]+)?\.env$ && -f "$pin_file" ]] ||
  fail "EKKLESIA_PLATFORM_PIN must name a ci/platform*.env file."

pin() {
  local value
  value="$(sed -n "s/^$1=//p" "$pin_file")"
  [[ -n "$value" ]] || fail "$(basename "$pin_file") has no $1."
  printf '%s' "$value"
}

repository="$(pin EKKLESIA_PLATFORM_REPOSITORY)"
ref="$(pin EKKLESIA_PLATFORM_REF)"
commit="$(pin EKKLESIA_PLATFORM_COMMIT)"
[[ "$commit" =~ ^[0-9a-f]{40}$ ]] || fail "EKKLESIA_PLATFORM_COMMIT must be a full commit SHA."
[[ "$ref" == refs/* ]] || fail "EKKLESIA_PLATFORM_REF must be a full Git ref."

rm -rf "$out"
mkdir -p "$out"
git -C "$out" init --quiet
git -C "$out" remote add origin "$repository"
if [[ "$ref" == refs/heads/* ]]; then
  git -C "$out" fetch --quiet --no-tags --depth=1 origin "+${commit}:refs/remotes/pinned" ||
    fail "cannot fetch the pinned platform commit."
else
  git -C "$out" fetch --quiet --no-tags --depth=1 origin "+${ref}:refs/remotes/pinned" ||
    fail "cannot fetch the pinned platform ref."
fi
[[ "$(git -C "$out" rev-parse "refs/remotes/pinned^{commit}")" == "$commit" ]] ||
  fail "the pinned ref does not resolve to EKKLESIA_PLATFORM_COMMIT."
git -C "$out" -c advice.detachedHead=false checkout --quiet --detach "$commit"
rm -rf "$out/.git"
echo "fetch-platform: Ekklesia ${commit} (${ref}, $(basename "$pin_file"))"
