#!/usr/bin/env bash
# TEMPORARY (Signage #14). Remove this file, and give every CI job back its plain
# `pnpm install --frozen-lockfile`, in the change that moves Signage to Core's first @ekklesia/*
# release on npm.
#
# The lockfile pins the @ekklesia/* 0.2.10 package train, and 0.2.10 only ever existed on the old
# Gitea registry: npm has no @ekklesia/* release yet (platform ADR 0105), so every install 404s. Until
# it has one, CI builds the train from Core's public GitHub source instead, with Core's own tools, and
# installs it in place of 0.2.10:
#
#   1. Fetches Core at the commit ci/platform-main.env pins (the Core the integration job already runs).
#   2. Writes the lockfile's train version into that copy (`scripts/release-version.ts`, the edit Core
#      makes to test a tree as one exact release) and builds the train (`scripts/package-release.ts
#      --allow-modified`, so its manifest says it must never be published). Nothing is published.
#   3. Serves the tarballs on loopback only, for this one install, and points the @ekklesia scope at
#      that server for this command alone (.npmrc is not edited).
#   4. Installs with --frozen-lockfile. In this checkout's pnpm-lock.yaml, only the integrity of a
#      train package whose bytes differ from 0.2.10's is replaced, and the script fails first if the
#      build's packages, dependencies, or peers differ from what the lockfile resolved. Every
#      third-party package still installs exactly as the committed lockfile pins it, checked against
#      its integrity. The edit stays for the rest of the job, because pnpm checks the installed tree
#      against the lockfile before every `pnpm <script>`; `git checkout -- pnpm-lock.yaml` undoes it.
#
#   bash ci/install-from-core-source.sh
set -Eeuo pipefail

root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
pin_file="$root/ci/platform-main.env"

fail() {
  echo "install-from-core-source: $*" >&2
  exit 1
}

(($# == 0)) || fail "this command takes no arguments."

pin() {
  local value
  value="$(sed -n "s/^$1=//p" "$pin_file")"
  [[ -n "$value" ]] || fail "$(basename "$pin_file") has no $1."
  printf '%s' "$value"
}
repository="$(pin EKKLESIA_PLATFORM_REPOSITORY)"
commit="$(pin EKKLESIA_PLATFORM_COMMIT)"
[[ "$commit" =~ ^[0-9a-f]{40}$ ]] || fail "EKKLESIA_PLATFORM_COMMIT must be a full commit SHA."

# The train version is the one Signage pins exactly: its @ekklesia/module-pack.
version="$(node -p 'require(process.argv[1]).devDependencies["@ekklesia/module-pack"]' "$root/package.json")"
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "package.json does not pin @ekklesia/module-pack exactly."

work="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/signage-core-source-XXXXXX")"
server_pid=""
cleanup() {
  [[ -z "$server_pid" ]] || kill "$server_pid" 2>/dev/null || true
  rm -rf -- "$work"
}
trap cleanup EXIT

echo "install-from-core-source: building the @ekklesia/* ${version} train from Ekklesia ${commit}"
core="$work/core"
mkdir -p "$core"
git -C "$core" init --quiet
git -C "$core" remote add origin "$repository"
git -C "$core" fetch --quiet --no-tags --depth=1 origin "+${commit}:refs/remotes/pinned" ||
  fail "cannot fetch the pinned platform commit."
[[ "$(git -C "$core" rev-parse "refs/remotes/pinned^{commit}")" == "$commit" ]] ||
  fail "the fetched commit is not EKKLESIA_PLATFORM_COMMIT."
git -C "$core" -c advice.detachedHead=false checkout --quiet --detach "$commit"

# Chained with &&: errexit does not apply inside a command whose status is tested.
if ! (
  cd "$core" &&
    pnpm install --frozen-lockfile --reporter=append-only &&
    node scripts/release-version.ts "$version" &&
    node scripts/package-release.ts --out "$work/train" --allow-modified
) >"$work/build.log" 2>&1; then
  tail -n 40 "$work/build.log" >&2
  fail "the package train did not build."
fi
release="$work/train/ekklesia-packages-${version}"
[[ -f "$release/ekklesia-package-train.json" ]] || fail "the build wrote no ${version} train."

# The train's tarballs, laid out as a registry serves them: /@ekklesia/<name>/-/<name>-<version>.tgz.
registry="$work/registry"
node --input-type=module - "$release" "$registry" "$root/pnpm-lock.yaml" "$core" <<'EOF' ||
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const [release, registry, lockfilePath, core] = process.argv.slice(2);
// Core's own YAML parser, from the install just made: Signage gains no dependency.
const { parse } = createRequire(path.join(core, "package.json"))("yaml");
const manifest = JSON.parse(readFileSync(path.join(release, "ekklesia-package-train.json"), "utf8"));
let text = readFileSync(lockfilePath, "utf8");
const lock = parse(text);
const sorted = (map) => JSON.stringify(Object.entries(map ?? {}).sort(([a], [b]) => (a < b ? -1 : 1)));
const problems = [];
const same = [];
const replaced = [];

for (const entry of manifest.packages) {
  const id = `${entry.name}@${manifest.version}`;
  const file = path.join(release, entry.file);
  const bytes = readFileSync(file);
  const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  const directory = path.join(registry, entry.name, "-");
  mkdirSync(directory, { recursive: true });
  copyFileSync(file, path.join(directory, `${entry.name.split("/")[1]}-${manifest.version}.tgz`));

  // The built package must declare what the lockfile resolved for this version: the same
  // dependencies at the same versions, and the same peers. A resolved peer is also listed among the
  // snapshot's dependencies, so it is compared as a peer only.
  const locked = lock.packages?.[id];
  const snapshots = Object.entries(lock.snapshots ?? {}).filter(
    ([key]) => key === id || key.startsWith(`${id}(`),
  );
  if (locked === undefined || snapshots.length === 0) {
    problems.push(`the lockfile does not resolve ${id}.`);
    continue;
  }
  const built = JSON.parse(execFileSync("tar", ["-xzOf", file, "package/package.json"], { encoding: "utf8" }));
  const peers = built.peerDependencies ?? {};
  const declared = { ...built.dependencies, ...built.optionalDependencies };
  if (sorted(peers) !== sorted(locked.peerDependencies)) {
    problems.push(`${id}: built peers ${sorted(peers)}, the lockfile's ${sorted(locked.peerDependencies)}.`);
  }
  for (const [key, snapshot] of snapshots) {
    const resolved = Object.fromEntries(
      Object.entries({ ...snapshot.dependencies, ...snapshot.optionalDependencies })
        .filter(([name]) => !(name in peers))
        .map(([name, version]) => [name, String(version).replace(/\(.*$/u, "")]),
    );
    if (sorted(declared) !== sorted(resolved)) {
      problems.push(`${key}: built dependencies ${sorted(declared)}, the lockfile's ${sorted(resolved)}.`);
    }
  }

  // Only this package's integrity changes, and only when the bytes differ from 0.2.10's.
  if (locked.resolution?.integrity === integrity) {
    same.push(entry.name);
    continue;
  }
  const line = `  '${id}':\n    resolution: {integrity: ${locked.resolution?.integrity}}\n`;
  const at = text.indexOf(line);
  if (at === -1 || text.indexOf(line, at + 1) !== -1) {
    problems.push(`the lockfile does not spell ${id}'s integrity exactly once.`);
    continue;
  }
  text = text.replace(line, `  '${id}':\n    resolution: {integrity: ${integrity}}\n`);
  replaced.push(entry.name);
}
const expected = Object.keys(lock.packages ?? {}).filter((key) => key.startsWith("@ekklesia/"));
const built = manifest.packages.map((entry) => `${entry.name}@${manifest.version}`);
for (const key of expected) if (!built.includes(key)) problems.push(`the build has no ${key}.`);
if (problems.length > 0) {
  console.error(problems.join("\n"));
  process.exit(1);
}
writeFileSync(lockfilePath, text);
console.log(`install-from-core-source: byte-identical to ${manifest.version}: ${same.join(", ") || "none"}`);
console.log(`install-from-core-source: built from Core source in place of ${manifest.version}: ${replaced.join(", ") || "none"}`);
EOF
  fail "the train built from Core's source does not match what the lockfile resolved."

# A loopback-only server for this install: the train's tarballs, and nothing else.
node --input-type=module - "$registry" "$work/port" <<'EOF' &
import { createReadStream, existsSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";

const [registry, portFile] = process.argv.slice(2);
const server = createServer((request, response) => {
  const name = decodeURIComponent(new URL(request.url, "http://localhost").pathname);
  const file = path.join(registry, path.normalize(name));
  if (request.method !== "GET" || !file.startsWith(`${registry}${path.sep}`) || !name.endsWith(".tgz") || !existsSync(file) || !statSync(file).isFile()) {
    console.error(`install-from-core-source: not served: ${request.method} ${request.url}`);
    response.writeHead(404).end();
    return;
  }
  response.writeHead(200, { "content-type": "application/octet-stream" });
  createReadStream(file).pipe(response);
});
server.listen(0, "127.0.0.1", () => writeFileSync(portFile, String(server.address().port)));
EOF
server_pid=$!
for _ in $(seq 1 50); do
  [[ -s "$work/port" ]] && break
  sleep 0.1
done
[[ -s "$work/port" ]] || fail "the loopback package server did not start."

pnpm --dir "$root" install --frozen-lockfile "--config.@ekklesia:registry=http://127.0.0.1:$(cat "$work/port")/"
echo "install-from-core-source: installed. This checkout's pnpm-lock.yaml names the built integrities; \`git checkout -- pnpm-lock.yaml\` restores it."
