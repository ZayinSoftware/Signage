#!/usr/bin/env bash
# Checks that Signage's CI cleans up every stack it starts, even when the runner kills a job (the
# platform's rule: docs/development/security.md, "Disposable stacks never outlive their job").
#
#   bash ci/check-cleanup.sh
#
# The `integration-platforms` job (one leg per pinned Core, aggregated as the required `integration`
# check) is the one that starts Docker stacks. It must have its own
# EKKLESIA_CI_JOB_KEY and remove its own stacks in a final `if: always()` step. GitHub-hosted runners
# give every job a fresh machine, so nothing sweeps other jobs' stale stacks. The pinned platform
# smoke owns and labels every image and container.
set -Eeuo pipefail

root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
workflow="$root/.github/workflows/ci.yml"
release_workflow="$root/.github/workflows/release.yml"
failures=0
check() {
  if eval "$1"; then
    echo "ok   $2"
  else
    echo "FAIL $2"
    failures=$((failures + 1))
  fi
}

# The integration job's lines, from its key to the next job (or the end of the file).
job="$(awk '/^  integration-platforms:$/ { inside = 1; print; next } inside && /^  [a-z][a-z-]*:$/ { exit } inside { print }' "$workflow")"
aggregate="$(awk '/^  integration:$/ { inside = 1; print; next } inside && /^  [a-z][a-z-]*:$/ { exit } inside { print }' "$workflow")"
line_of() { grep -n -F -- "$1" <<<"$job" | head -1 | cut -d: -f1 || true; }

run="$(line_of 'bash ci/integration.sh')"
own="$(line_of 'ci-sweep.sh --job')"
last_step="$(grep -n -- "      - name:" <<<"$job" | tail -1 | cut -d: -f1 || true)"

check '[[ -n "$job" ]]' "the workflow has an integration job"
first_release_step="$(awk '/^  prepare:$/ { inside = 1 } inside && /^      - name:/ { print; exit }' "$release_workflow")"
first_abandon_step="$(awk '/^  abandon:$/ { inside = 1 } inside && /^      - name:/ { print; exit }' "$release_workflow")"
check '! grep -qi "publishing is not enabled" "$release_workflow" && grep -q "name: Check out repository$" <<<"$first_release_step" && grep -q "name: Refuse a dry run$" <<<"$first_abandon_step"' \
  "publishing is enabled (ADR 0016 decision 8): a release starts with its checkout, and abandon by refusing a dry run"
check '! grep -q "if: false" <<<"$job"' "the integration job is enabled"
check 'grep -q "EKKLESIA_CI_JOB_KEY: signage-integration-\${{ matrix.platform }}" <<<"$job"' "each integration leg names its stacks with its own key"
check 'grep -q "name: integration$" <<<"$aggregate" && grep -q "needs: integration-platforms" <<<"$aggregate" && grep -q "if: always()" <<<"$aggregate"' \
  "the required integration check passes only when every platform leg passed"
check '! grep -q "ci-sweep.sh --stale" <<<"$job"' "it never sweeps other jobs' stacks (each hosted runner is fresh)"
check '[[ -n "$own" && -n "$run" ]] && ((own > run)) && ((own > last_step))' \
  "its last step removes its own stacks"
check 'sed -n "${last_step},\$p" <<<"$job" | grep -q "if: always()"' "that last step always runs"
check 'grep -q "EKKLESIA_SMOKE_MODULE_RELEASE_DIR" "$root/ci/integration.sh" && grep -q "bash scripts/smoke-deploy.sh" "$root/ci/integration.sh"' \
  "the integration delegates its external package to the platform smoke"
for pin in platform.env platform-main.env; do
  check 'grep -Eq "^EKKLESIA_PLATFORM_REF=refs/(pull/[0-9]+/head|heads/main|tags/v[0-9]+\.[0-9]+\.[0-9]+)$" "$root/ci/$pin" && grep -Eq "^EKKLESIA_PLATFORM_COMMIT=[0-9a-f]{40}$" "$root/ci/$pin"' \
    "the platform harness ${pin} is pinned by full ref and commit"
done
check 'grep -q "^EKKLESIA_PLATFORM_REF=refs/tags/" "$root/ci/platform.env"' \
  "the minimum leg is a released Core, by its tag"
floor="$(sed -n 's/^    "platform": ">=\([0-9.]*\) .*/\1/p' "$root/ekklesia.module.json")"
check '[[ -n "$floor" ]] && grep -qxF "EKKLESIA_PLATFORM_REF=refs/tags/v$floor" "$root/ci/platform.env"' \
  "the minimum leg is the lowest Core the manifest's range admits"
check 'grep -Eq "^          - minimum$" <<<"$job" && grep -Eq "^          - main$" <<<"$job"' \
  "integration runs both legs: the minimum Core and Core main"
check 'grep -qF "rev-parse \"refs/remotes/pinned^{commit}\"" "$root/ci/fetch-platform.sh" && grep -q "does not resolve to EKKLESIA_PLATFORM_COMMIT" "$root/ci/fetch-platform.sh"' \
  "the fetch verifies that the pinned ref resolves to the pinned commit"

# Normal CI builds the canonical archive once and hands those exact bytes to integration through a
# GitHub Actions v4 artifact. It must contain no release trigger, permission, or mutation path.
package_job="$(awk '/^  package:$/ { inside = 1; print; next } inside && /^  [a-z][a-z-]*:$/ { exit } inside { print }' "$workflow")"
check 'grep -q "pull_request:" "$workflow" && grep -q "push:" "$workflow"' \
  "normal CI still runs for pull requests and main pushes"
check 'grep -Eq "^  merge_group:$" "$workflow" && grep -Eq "^      - checks_requested$" "$workflow"' \
  "normal CI also runs when a merge queue asks for checks"
check '! grep -Eq "github\.(event_name|event\.pull_request|head_ref|base_ref)" "$workflow"' \
  "no CI job or step decides by event, so a merge group runs everything a pull request runs"
check '! grep -q "workflow_dispatch:" "$workflow" && ! grep -q "tags:" "$workflow"' \
  "normal CI has no manual-publish or tag trigger"
check '! grep -q "contents: write" "$workflow" && ! grep -q "github.token" "$workflow"' \
  "normal CI has no release-specific permission or token"
check '! grep -q "ci/release.py" "$workflow" && ! grep -q "ekklesia-corresponding-source" "$workflow"' \
  "normal CI cannot publish or prepare release assets"
check 'grep -q "bash ci/package.sh" <<<"$package_job" && grep -q "actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02" <<<"$package_job"' \
  "the package job builds and transfers one canonical artifact"
check 'grep -q "actions/download-artifact@d3f86a106a0bac45b974a628896c90dbdf5c8093" <<<"$job" && ! grep -Eq "ci/package.sh|ekklesia-pack-module" <<<"$job"' \
  "integration downloads that artifact and never rebuilds it"
check 'grep -q "needs.package.outputs.sha256" <<<"$job" && grep -q "GITHUB_OUTPUT" "$root/ci/package.sh"' \
  "integration binds the downloaded bytes to the package job's digest"

# Releasing is an explicit maintainer action, one workflow (docs/releasing.md, ADR 0016). `prepare`
# decides whether the release may happen, makes the release commit, checks its versions, gates it as CI
# does, packages it once, and integration-tests that package; only then may `record` and `finalize`,
# the jobs that hold the release App's token, record and publish exactly that, and `authorize`, the
# only job that can sign, sign Ekklesia's release authorization of it.
prepare_job="$(awk '/^  prepare:$/ { inside = 1; print; next } inside && /^  [a-z][a-z-]*:$/ { exit } inside { print }' "$release_workflow")"
record_job="$(awk '/^  record:$/ { inside = 1; print; next } inside && /^  [a-z][a-z-]*:$/ { exit } inside { print }' "$release_workflow")"
finalize_job="$(awk '/^  finalize:$/ { inside = 1; print; next } inside && /^  [a-z][a-z-]*:$/ { exit } inside { print }' "$release_workflow")"
verify_job="$(awk '/^  verify:$/ { inside = 1; print; next } inside && /^  [a-z][a-z-]*:$/ { exit } inside { print }' "$release_workflow")"
authorize_job="$(awk '/^  authorize:$/ { inside = 1; print; next } inside && /^  [a-z][a-z-]*:$/ { exit } inside { print }' "$release_workflow")"
abandon_job="$(awk '/^  abandon:$/ { inside = 1; print; next } inside && /^  [a-z][a-z-]*:$/ { exit } inside { print }' "$release_workflow")"
step_line() { grep -n -F -- "$2" <<<"$1" | head -1 | cut -d: -f1 || true; }
check '[[ ! -e "$root/.github/workflows/publish-release.yml" ]] && [[ "$(grep -l "workflow_dispatch:" "$root"/.github/workflows/*.yml)" == "$release_workflow" ]]' \
  "Release Signage is the only manual workflow; there is no second publishing path"
check 'grep -q "workflow_dispatch:" "$release_workflow" && ! grep -Eq "^  (pull_request|pull_request_target|push|schedule):" "$release_workflow"' \
  "releasing is workflow_dispatch only and cannot run for a PR, push, or schedule"
check 'grep -q "      version:" "$release_workflow" && grep -q "required: true" "$release_workflow" && grep -q "      dry_run:" "$release_workflow" && grep -q "      prerelease:" "$release_workflow"' \
  "a release takes an explicit version, a pre-release flag, and a dry run"
check 'grep -q "group: release-signage" "$release_workflow" && grep -q "cancel-in-progress: false" "$release_workflow"' \
  "releases never overlap and are never cancelled part way"
plan="$(step_line "$prepare_job" "ci/release.py plan")"
commit="$(step_line "$prepare_job" "ci/release.py commit")"
checkout="$(step_line "$prepare_job" 'git checkout --quiet --detach "$RELEASE_COMMIT"')"
version_check="$(step_line "$prepare_job" "ci/release.py check")"
install="$(step_line "$prepare_job" "pnpm install --frozen-lockfile")"
package="$(step_line "$prepare_job" "bash ci/package.sh")"
integration="$(step_line "$prepare_job" "bash ci/integration.sh")"
source_build="$(step_line "$prepare_job" "ekklesia-corresponding-source build")"
seal="$(step_line "$prepare_job" "ci/release.py seal")"
check '[[ -n "$plan" && -n "$commit" && -n "$checkout" && -n "$version_check" && -n "$install" && -n "$package" && -n "$integration" && -n "$seal" ]] && ((plan < commit && commit < checkout && checkout < version_check && version_check < install && install < package && package < integration && integration < source_build && source_build < seal))' \
  "prepare plans, commits, checks the release commit's versions, then installs, packages, integrates (with the package pair alone), builds the source, and seals"
check 'grep -q "pnpm lint" <<<"$prepare_job" && grep -q "pnpm typecheck" <<<"$prepare_job" && grep -q "pnpm test" <<<"$prepare_job" && grep -q "pnpm validate" <<<"$prepare_job" && grep -q "ci/test_release.py" <<<"$prepare_job"' \
  "the release commit passes the same gate as CI"
check '[[ "$(grep -c "bash ci/package.sh" "$release_workflow")" -eq 1 ]] && grep -q "SIGNAGE_SOURCE_REVISION: \${{ steps.commit.outputs.commit }}" <<<"$prepare_job"' \
  "the release builds its Module Package exactly once, from the release commit"
check 'grep -q "release-assets.py verify-package" <<<"$prepare_job" && grep -q "ekklesia-corresponding-source verify" <<<"$prepare_job" && grep -q "ci/integration.sh.*build/release-assets" <<<"$prepare_job"' \
  "the package is verified, installed into Ekklesia, and given verified corresponding source"
moved_sources="$(step_line "$prepare_job" "bash ci/moved-sources.sh")"
source_acquire="$(step_line "$prepare_job" "ekklesia-corresponding-source acquire")"
check '[[ -n "$moved_sources" && -n "$source_acquire" ]] && ((moved_sources < source_acquire && source_acquire < source_build))' \
  "a recorded source file whose address moved is in the cache before the sources are acquired"
check 'grep -q "name: release-prepared" <<<"$prepare_job" && grep -q "name: release-prepared" <<<"$record_job" && grep -q "name: release-prepared" <<<"$authorize_job" && grep -q "name: release-prepared" <<<"$finalize_job" && grep -q "needs: prepare$" <<<"$record_job" && grep -q "needs: \[prepare, record\]" <<<"$verify_job" && grep -q "needs: \[prepare, record, verify\]" <<<"$authorize_job" && grep -q "needs: \[prepare, record, verify, authorize\]" <<<"$finalize_job"' \
  "record, authorize and finalize receive only what prepare proved; authorize signs only after verify, and finalize publishes only after authorize"
check 'grep -qF "if: needs.prepare.outputs.mode == '"'"'release'"'"' && github.ref == '"'"'refs/heads/main'"'"'" <<<"$record_job"' \
  "a dry run, or a run off main, never reaches the jobs that write"
check 'grep -qF "release_manifest_sha256: \${{ steps.seal.outputs.release_manifest_sha256 }}" <<<"$prepare_job" && grep -qF "RELEASE_MANIFEST_SHA256: \${{ needs.prepare.outputs.release_manifest_sha256 }}" <<<"$record_job" && [[ "$(grep -cF "RELEASE_MANIFEST_SHA256: \${{ needs.prepare.outputs.release_manifest_sha256 }}" <<<"$authorize_job")" -eq 2 ]] && grep -qF "RELEASE_MANIFEST_SHA256: \${{ needs.prepare.outputs.release_manifest_sha256 }}" <<<"$finalize_job"' \
  "record, authorize and finalize trust the artifact only at the release manifest digest prepare sealed"
check 'grep -q "name: release-recorded" <<<"$record_job" && grep -q "name: release-recorded" <<<"$verify_job" && grep -q "name: release-prepared" <<<"$verify_job" && grep -q "ci/release.py verify$" <<<"$verify_job" && grep -qF "RELEASE_MANIFEST_SHA256: \${{ needs.prepare.outputs.release_manifest_sha256 }}" <<<"$verify_job" && grep -q "ekklesia-corresponding-source verify" <<<"$verify_job"' \
  "verify checks what record read back from the draft, and the corresponding source again (ADR 0017)"
check 'grep -qF "RELEASE_TOKEN: \${{ github.token }}" <<<"$verify_job" && ! grep -Eq "secrets\.|create-github-app-token|id-token|attestations" <<<"$verify_job" && [[ "$(grep -A 2 "^    permissions:" <<<"$verify_job" | tail -n 2 | tr -d " " | paste -sd ,)" == "contents:read,steps:" ]]' \
  "verify holds only the job's read-only token: no secret, App token, environment or signing permission"
check 'grep -q "^permissions: {}$" "$release_workflow" && ! grep -Eq "^ +contents: write" "$release_workflow" && ! grep -q "secrets\." <<<"$prepare_job"' \
  "no job can write with its own token, and prepare has no secret"
check 'grep -q "environment: release" <<<"$record_job" && grep -q "environment: release" <<<"$authorize_job" && grep -q "environment: release" <<<"$finalize_job" && grep -q "environment: release" <<<"$abandon_job" && ! grep -q "environment:" <<<"$prepare_job" && ! grep -q "environment:" <<<"$verify_job"' \
  "the jobs that hold the release App's token or sign run in the release environment, and only they do"
check '[[ "$(grep -c "actions/create-github-app-token@f418cff399f7aef4c2f0ad47e25ca7a6abbdd6fc" "$release_workflow")" -eq 3 ]] && [[ "$(grep -c "permission-contents: write" "$release_workflow")" -eq 3 ]] && [[ "$(grep -c "RELEASE_TOKEN: \${{ steps.app.outputs.token }}" <<<"$record_job")" -eq 1 ]] && [[ "$(grep -c "RELEASE_TOKEN: \${{ steps.app.outputs.token }}" <<<"$finalize_job")" -eq 1 ]] && [[ "$(grep -c "RELEASE_TOKEN: \${{ steps.app.outputs.token }}" <<<"$abandon_job")" -eq 1 ]] && ! grep -q "EKKLESIA_RELEASE_TOKEN" "$release_workflow"' \
  "record, finalize and abandon write with Signage's own release App's token, never a shared one"
for job in record_job finalize_job abandon_job; do
  actors="$(step_line "${!job}" "ci/release.py actors")"
  mint="$(step_line "${!job}" "create-github-app-token")"
  check '[[ -n "$actors" && -n "$mint" ]] && ((actors < mint))' \
    "${job%_job} checks who started the attempt before it holds a credential"
done
# `authorize` (ADR 0016 decisions 4 and 5) signs with the job's own ID token and nothing else: no
# secret, no App token, and it alone may sign or write attestations. Ekklesia's code is the released
# Core's that ci/platform.env pins, never another path, and it looks for an earlier authorization before
# it signs, signs only when there is none, and hands nothing on that Ekklesia's verifier refuses.
authorize_permissions="$(awk '/^    permissions:$/ { inside = 1; next } inside && /^      #/ { next } inside && /^      [^ ]/ { print; next } inside { exit }' <<<"$authorize_job" | tr -d " " | paste -sd ,)"
check '[[ "$authorize_permissions" == "contents:read,id-token:write,attestations:write" ]] && ! grep -Eq "secrets\.|create-github-app-token|steps\.app\." <<<"$authorize_job" && grep -qF "RELEASE_TOKEN: \${{ github.token }}" <<<"$authorize_job"' \
  "authorize holds only its read token and its ID token: no secret and no App token"
check '[[ "$(grep -c "id-token: write" "$release_workflow")" -eq 1 && "$(grep -c "attestations: write" "$release_workflow")" -eq 1 ]] && [[ "$(grep -c "uses: actions/attest@" "$release_workflow")" -eq 1 ]] && grep -q "uses: actions/attest@1e69f48acb82d1966a394da916b4c1698aa569d6 # v4.2.2" <<<"$authorize_job"' \
  "only authorize can sign, with actions/attest pinned by commit"
check '! grep -q "RELEASE_AUTHORIZATION_SCRIPT" "$release_workflow" && ! grep -q "EKKLESIA_PLATFORM_PIN" "$release_workflow" && [[ "$(grep -c "bash ci/fetch-platform.sh" <<<"$authorize_job")" -eq 1 ]] && [[ "$(grep -c "bash ci/fetch-platform.sh" <<<"$finalize_job")" -eq 1 ]]' \
  "authorize and finalize take Ekklesia's code only from the released Core ci/platform.env pins"
authorize_actors="$(step_line "$authorize_job" "ci/release.py actors")"
find="$(step_line "$authorize_job" "ci/release.py authorization find")"
attest="$(step_line "$authorize_job" "uses: actions/attest@")"
authorization_verify="$(step_line "$authorize_job" "ci/release.py authorization verify")"
handed="$(step_line "$authorize_job" "name: release-authorized")"
check '[[ -n "$authorize_actors" && -n "$find" && -n "$attest" && -n "$authorization_verify" && -n "$handed" ]] && ((authorize_actors < find && find < attest && attest < authorization_verify && authorization_verify < handed))' \
  "authorize checks who started the attempt, looks for an earlier authorization, signs, verifies, then hands on"
check 'grep -qF "if: steps.earlier.outputs.found == '"'"'false'"'"'" <<<"$(sed -n "$((attest - 3)),$((attest))p" <<<"$authorize_job")" && grep -qF "predicate-type: \${{ steps.earlier.outputs.predicate_type }}" <<<"$authorize_job" && grep -qF "authorization_sha256: \${{ steps.authorized.outputs.authorization_sha256 }}" <<<"$authorize_job" && grep -qF "authorized_manifest_sha256: \${{ steps.earlier.outputs.manifest_sha256 }}" <<<"$authorize_job"' \
  "a version is signed only when no authorization of it exists, under Ekklesia's predicate type"
finalize_verifier="$(step_line "$finalize_job" "release-authorization.mjs acquire")"
finalize_mint="$(step_line "$finalize_job" "create-github-app-token")"
check 'grep -q "name: release-authorized" <<<"$finalize_job" && grep -qF "AUTHORIZATION_SHA256: \${{ needs.authorize.outputs.authorization_sha256 }}" <<<"$finalize_job" && grep -qF "AUTHORIZED_MANIFEST_SHA256: \${{ needs.authorize.outputs.authorized_manifest_sha256 }}" <<<"$finalize_job" && grep -qF "RELEASE_VERIFIER_ARCHIVE: \${{ runner.temp }}/verifier.tar.gz" <<<"$finalize_job" && [[ -n "$finalize_verifier" && -n "$finalize_mint" ]] && ((finalize_verifier < finalize_mint))' \
  "finalize takes the authorization only at the digests authorize reported, and fetches the verifier before it holds the App token"
# One release at a time (ADR 0016 decision 7): `plan`, and `record` again before it holds the App token,
# verify other versions' releases and main's record with Ekklesia's code and its pinned verifier.
prepare_verifier="$(step_line "$prepare_job" "release-authorization.mjs acquire")"
record_verifier="$(step_line "$record_job" "release-authorization.mjs acquire")"
record_mint="$(step_line "$record_job" "create-github-app-token")"
check '[[ "$(grep -c "bash ci/fetch-platform.sh" <<<"$record_job")" -eq 1 ]] && [[ -n "$prepare_verifier" && -n "$plan" && -n "$record_verifier" && -n "$record_mint" ]] && ((prepare_verifier < plan && record_verifier < record_mint)) && [[ "$(grep -cF "RELEASE_VERIFIER_ARCHIVE: \${{ runner.temp }}/verifier.tar.gz" <<<"$prepare_job")" -eq 1 ]] && [[ "$(grep -cF "RELEASE_VERIFIER_ARCHIVE: \${{ runner.temp }}/verifier.tar.gz" <<<"$record_job")" -eq 1 ]]' \
  "plan, and record before it holds the App token, check main's record of unfinished versions with the pinned verifier"
# abandon (ADR 0016 decision 7) runs instead of a release, only on main, and deletes a recorded
# version's drafts only after it has checked every line of main's record with the pinned verifier.
abandon_verifier="$(step_line "$abandon_job" "release-authorization.mjs acquire")"
abandon_mint="$(step_line "$abandon_job" "create-github-app-token")"
abandon_run="$(step_line "$abandon_job" "ci/release.py abandon")"
abandon_dry_run="$(step_line "$abandon_job" 'if: ${{ inputs.dry_run }}')"
check 'grep -q "      abandon:" "$release_workflow" && grep -qF "if: \${{ !inputs.abandon }}" <<<"$prepare_job" && grep -qF "if: \${{ inputs.abandon && github.ref == '"'"'refs/heads/main'"'"' }}" <<<"$abandon_job" && ! grep -q "needs:" <<<"$abandon_job" && [[ "$(grep -c "ci/release.py abandon" "$release_workflow")" -eq 1 ]]' \
  "abandon runs instead of a release, only on main, and nothing else runs with it"
check '[[ "$(grep -c "bash ci/fetch-platform.sh" <<<"$abandon_job")" -eq 1 ]] && [[ -n "$abandon_verifier" && -n "$abandon_mint" && -n "$abandon_run" ]] && ((abandon_verifier < abandon_mint && abandon_mint < abandon_run)) && [[ "$(grep -cF "RELEASE_VERIFIER_ARCHIVE: \${{ runner.temp }}/verifier.tar.gz" <<<"$abandon_job")" -eq 1 ]] && ! grep -Eq "id-token|attestations|SIGNAGE_RELEASE_AUTHORIZATION_RULESETS" <<<"$abandon_job"' \
  "abandon checks main's record with the pinned verifier, fetched before it holds the App token, and can sign nothing"
check '[[ -n "$abandon_dry_run" && -n "$abandon_mint" ]] && ((abandon_dry_run < abandon_mint)) && sed -n "${abandon_dry_run},$((abandon_dry_run + 3))p" <<<"$abandon_job" | grep -q "exit 1" && grep -qF "RELEASE_DRY_RUN: \${{ inputs.dry_run }}" <<<"$abandon_job"' \
  "abandon with Dry run is refused before any credential exists, and release.py abandon refuses it too"
check 'grep -q "^/.github/unfinished-releases.txt @jpeet1218$" "$root/.github/CODEOWNERS" && grep -q "^/.github/release-authorizations/ @jpeet1218$" "$root/.github/CODEOWNERS" && [[ -f "$root/.github/unfinished-releases.txt" ]]' \
  "the record of unfinished versions and the authorizations main keeps change only with the maintainer's review"
check '[[ "$(grep -c "SIGNAGE_RELEASE_AUTHORIZATION_RULESETS" <<<"$finalize_job")" -eq 1 ]] && grep -qF "RELEASE_AUTHORIZATION_RULESETS: \${{ vars.SIGNAGE_RELEASE_AUTHORIZATION_RULESETS }}" <<<"$finalize_job" && [[ "$(grep -c "SIGNAGE_RELEASE_AUTHORIZATION_RULESETS" "$release_workflow")" -eq 2 ]]' \
  "finalize, and only finalize, reads the rulesets an administrator verified for the kept authorization"
record="$(step_line "$record_job" "ci/release.py record")"
finalize="$(step_line "$finalize_job" "ci/release.py finalize")"
check '[[ -n "$record" && -n "$finalize" ]] && ! grep -Eq "git push|git tag|release-assets.py publish" "$release_workflow"' \
  "record prepares the draft, the branch and the tag, finalize publishes, and only through ci/release.py"
check 'grep -q "python3 -m unittest ci/test_release_assets.py ci/test_release.py" "$workflow"' \
  "normal CI runs the release automation tests"
check 'grep -q "python3 ci/release_version.py set " "$workflow"' \
  "normal CI proves the tests pass at a version other than the one main states"

# The release also owns a Docker integration stack, so it follows the same cleanup rule.
release_own="$(step_line "$prepare_job" 'ci-sweep.sh --job')"
check '! grep -q "ci-sweep.sh --stale" <<<"$prepare_job"' \
  "the release never sweeps other jobs' stacks (each hosted runner is fresh)"
check '[[ -n "$release_own" && -n "$integration" ]] && ((release_own > integration)) && sed -n "$((release_own - 4)),${release_own}p" <<<"$prepare_job" | grep -q "if: always()"' \
  "the release always removes its own stacks after integration"
check 'grep -q "EKKLESIA_CI_JOB_KEY: signage-release" <<<"$prepare_job"' \
  "the release names its stacks with its own key"

((failures == 0)) || {
  echo "check-cleanup: ${failures} check(s) failed." >&2
  exit 1
}
