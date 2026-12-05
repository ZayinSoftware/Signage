#!/usr/bin/env bash
# Gives the canonical linux-x64-glibc Module Package pair from the package job to the pinned
# platform's generic deployment smoke. The platform image contains no Signage source:
# its verifier extracts the package into installation-owned module storage before migrations,
# discovery, browser UI/display checks, restart, container recreation, disable/re-enable, removal,
# and reinstall are exercised against disposable PostgreSQL and object-storage services.
#
#   bash ci/package.sh
#   bash ci/fetch-platform.sh
#   bash ci/integration.sh
set -Eeuo pipefail

root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
platform="$root/build/platform"
release="${1:-$root/build/module-package}"
[[ -f "$platform/scripts/smoke-deploy.sh" ]] || {
  echo "integration: run bash ci/fetch-platform.sh first." >&2
  exit 1
}

mapfile -t archives < <(find "$release" -maxdepth 1 -type f -name 'signage-*-linux-x64-glibc.tar.gz' -print)
[[ "${#archives[@]}" -eq 1 ]] || {
  echo "integration: expected exactly one prebuilt Module Package archive." >&2
  exit 1
}
archive="${archives[0]}"
checksum="$archive.sha256"
[[ -f "$checksum" ]] || {
  echo "integration: missing $(basename "$checksum")." >&2
  exit 1
}
(cd "$release" && sha256sum --check --strict "$(basename "$checksum")")
digest="$(sha256sum "$archive" | cut -d' ' -f1)"
if [[ -n "${EXPECTED_PACKAGE_SHA256:-}" && "$digest" != "$EXPECTED_PACKAGE_SHA256" ]]; then
  echo "integration: prebuilt package sha256 $digest differs from the package job's $EXPECTED_PACKAGE_SHA256." >&2
  exit 1
fi

scenarios="$(sed -e 's/#.*//' -e '/^[[:space:]]*$/d' "$root/ci/display-scenarios" | tr '\n' ' ')"
[[ -n "${scenarios// /}" ]] || {
  echo "integration: ci/display-scenarios lists no scenario." >&2
  exit 1
}
echo "integration: consuming prebuilt $(basename "$archive"); scenarios: ${scenarios}"

# A Core release, pinned by its tag, is tested as exactly that release: the image reports the tag's own
# version. (Core main reports the next release's version, which its smoke computes from the tags.)
pin_file="$root/${EKKLESIA_PLATFORM_PIN:-ci/platform.env}"
platform_ref="$(sed -n 's/^EKKLESIA_PLATFORM_REF=//p' "$pin_file")"
if [[ "$platform_ref" =~ ^refs/tags/v([0-9]+\.[0-9]+\.[0-9]+)$ ]]; then
  export EKKLESIA_SMOKE_PLATFORM_VERSION="${BASH_REMATCH[1]}"
  echo "integration: testing against the released platform ${EKKLESIA_SMOKE_PLATFORM_VERSION}"
else
  # A branch (Core main) is tested as the release it becomes next, read from the platform's releases
  # (Ekklesia ADR 0082): main states its line's development version (`0.2.0-development`), so that is
  # the next release of that line after its highest release, or `<line>.0` when the line has none.
  # A main that still states a release version (before ADR 0082) is tested as the next patch after the
  # highest release, or as its own version when that is newer. The fetched copy has no Git history, so
  # the tags are read from the platform repository here, and the version handed to the smoke
  # explicitly. Releases made before Ekklesia moved to GitHub have no tag there; the platform lists
  # them in its .github/earlier-releases.txt, which its own release tools and smoke read beside the
  # tags, and so does this.
  platform_repository="$(sed -n 's/^EKKLESIA_PLATFORM_REPOSITORY=//p' "$pin_file")"
  tags="$(
    {
      git ls-remote --tags --refs "$platform_repository" 'v*' | sed 's#.*refs/tags/v##' || true
      sed -e 's/#.*$//' -e 's/[[:space:]]//g' "$platform/.github/earlier-releases.txt" 2>/dev/null || true
    } | grep -E '^[0-9]+\.[0-9]+\.[0-9]+$' | sort -uV
  )" || true
  highest="$(tail -n 1 <<<"$tags")"
  current="$(sed -n 's/^  "version": "\([0-9A-Za-z.-]*\)",$/\1/p' "$platform/package.json" | head -n 1)"
  [[ -n "$highest" && -n "$current" ]] || {
    echo "integration: cannot determine the platform's next release version." >&2
    exit 1
  }
  if [[ "$current" =~ ^([0-9]+)\.([0-9]+)\.0-development$ ]]; then
    line="${BASH_REMATCH[1]}.${BASH_REMATCH[2]}"
    in_line="$(grep -E "^${BASH_REMATCH[1]}\.${BASH_REMATCH[2]}\.[0-9]+$" <<<"$tags" | tail -n 1 || true)"
    if [[ -z "$in_line" ]]; then
      next="${line}.0"
    else
      IFS=. read -r major minor patch <<<"$in_line"
      next="${major}.${minor}.$((patch + 1))"
    fi
  elif [[ "$(printf '%s\n%s\n' "$highest" "$current" | sort -V | tail -n 1)" == "$current" && "$current" != "$highest" ]]; then
    next="$current"
  else
    IFS=. read -r major minor patch <<<"$highest"
    next="${major}.${minor}.$((patch + 1))"
  fi
  export EKKLESIA_SMOKE_PLATFORM_VERSION="$next"
  echo "integration: testing against platform ${platform_ref} as its next release, ${next}"
fi

cd "$platform"
EKKLESIA_SMOKE_TOPOLOGY=split \
  EKKLESIA_SMOKE_MODULE_RELEASE_DIR="$release" \
  EKKLESIA_SMOKE_MODULE_ID=signage \
  EKKLESIA_SMOKE_MODULE_PROBE_PATH=/api/v1/modules/signage/channel-groups \
  EKKLESIA_SMOKE_DISPLAY_DEVICE=1 \
  EKKLESIA_SMOKE_DISPLAY_SCENARIOS="$scenarios" \
  EKKLESIA_SMOKE_WATCH_MS=120000 \
  EKKLESIA_SMOKE_RECYCLE_WATCH_MS=120000 \
  bash scripts/smoke-deploy.sh
