#!/usr/bin/env python3
"""GitHub's REST API as Signage's release uses it (ADR 0016, Ekklesia ADR 0108).

It provides one transport with the credential rules, `main`'s protection record, CI evidence checked
by identity (0108 §3), and the ruleset pre-flight (0108 §4). It mirrors Ekklesia's
`scripts/release-github.ts`, so both repositories release by the same rules. It uses only Python's
standard library: the release jobs install nothing to talk to GitHub.

A credential goes only to the configured API and upload hosts, and never across a redirect to
another origin. Only a read follows a redirect, and only to its own origin or to one of GitHub's
fixed download origins over HTTPS. A write is never sent anywhere twice. Errors name the method, the
path and the status, never the token, a header or a response body.
"""

from __future__ import annotations

import json
import re
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from typing import Callable

# Where GitHub serves a release asset after redirecting its download. Apart from the origin a read
# started on, these are the only origins the release follows a redirect to. They are fixed here, HTTPS
# only, and no input or variable adds one.
DOWNLOAD_ORIGINS: tuple[str, ...] = (
    "https://release-assets.githubusercontent.com",
    "https://objects.githubusercontent.com",
)

# The GitHub Actions app: the only app whose check runs count as CI (0108 §3).
GITHUB_ACTIONS_APP_ID = 15368
# The workflow whose runs are CI.
CI_WORKFLOW = ".github/workflows/ci.yml"

API_VERSION = "2022-11-28"
TIMEOUT_SECONDS = 30
MAX_REDIRECTS = 3
MAX_PAGES = 50
READS = frozenset({"GET", "HEAD"})
LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "[::1]", "::1"})
FAILED_CONCLUSIONS = frozenset({"failure", "timed_out", "startup_failure"})


class ServerError(RuntimeError):
    """A failed request, described without the token, the headers or the body."""

    def __init__(self, message: str, status: int, code: str | None = None) -> None:
        super().__init__(message)
        self.status = status
        # GitHub's validation code (`already_exists`, ...), when it sent one: a field, never free text.
        self.code = code


@dataclass(frozen=True)
class GitHub:
    repository: str  # Owner/Repo
    api_url: str  # such as https://api.github.com, no trailing slash
    uploads_url: str  # such as https://uploads.github.com
    server_url: str  # such as https://github.com
    token: str | None = field(default=None, repr=False)

    def anonymous(self) -> "GitHub":
        return GitHub(self.repository, self.api_url, self.uploads_url, self.server_url, None)


@dataclass(frozen=True)
class Response:
    status: int
    headers: dict[str, str]
    data: bytes

    def json(self) -> object:
        return json.loads(self.data) if self.data else None


def _mapping(value: object) -> dict:
    return value if isinstance(value, dict) else {}


def origin_of(url: str) -> str:
    parts = urllib.parse.urlsplit(url)
    if not parts.scheme or not parts.netloc:
        raise ValueError("not a URL")
    return f"{parts.scheme}://{parts.netloc}".lower()


def _path(url: str) -> str:
    return urllib.parse.urlsplit(url).path


def credential_allowed(github: GitHub, url: str) -> bool:
    """Whether `url` is one the credential may be sent to: the API host or the upload host."""
    origin = origin_of(url)
    return origin in (origin_of(github.api_url), origin_of(github.uploads_url))


def redirect_problem(from_url: str, to_url: str) -> str | None:
    """Why a read may not follow a redirect from `from_url` to `to_url`, or None when it may."""
    source, target = urllib.parse.urlsplit(from_url), urllib.parse.urlsplit(to_url)
    # The offline tests' fake GitHub serves each of its hosts over plain HTTP on loopback, and its
    # downloads move between them. A real run starts on GitHub's HTTPS hosts, never on loopback.
    if (source.scheme == "http" and target.scheme == "http"
            and (source.hostname or "") in LOOPBACK_HOSTS and (target.hostname or "") in LOOPBACK_HOSTS):
        return None
    if origin_of(to_url) != origin_of(from_url) and origin_of(to_url) not in DOWNLOAD_ORIGINS:
        return "was redirected to a host that is not an approved download origin."
    if target.scheme != "https":
        return "was redirected to a destination that is not HTTPS."
    return None


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):  # noqa: ANN001, D102
        return None


_OPENER = urllib.request.build_opener(_NoRedirect)


def _validation_code(data: bytes) -> str | None:
    try:
        errors = json.loads(data).get("errors") or []
        code = errors[0].get("code") if errors and isinstance(errors[0], dict) else None
    except (ValueError, AttributeError):
        return None
    return code if isinstance(code, str) and re.fullmatch(r"[a-z_]{1,40}", code) else None


def request(github: GitHub, method: str, url: str, *, json_body: object | None = None,
            body: bytes | None = None, content_type: str | None = None, accept: str | None = None,
            anonymous: bool = False, accept_404: bool = False) -> Response:
    current = url
    with_credential = not anonymous and github.token is not None
    hop = 0
    while True:
        headers = {
            "Accept": accept or "application/vnd.github+json",
            "User-Agent": "signage-release",
            "X-GitHub-Api-Version": API_VERSION,
        }
        if with_credential and credential_allowed(github, current):
            headers["Authorization"] = f"Bearer {github.token}"
        data = body
        if json_body is not None:
            headers["Content-Type"] = "application/json"
            data = json.dumps(json_body).encode()
        elif body is not None:
            headers["Content-Type"] = content_type or "application/octet-stream"
        where = f"{method} {_path(current)}"
        status, response_headers, payload = 0, {}, b""
        try:
            with _OPENER.open(urllib.request.Request(current, data=data, method=method, headers=headers),
                              timeout=TIMEOUT_SECONDS) as answer:
                status, response_headers, payload = answer.status, dict(answer.headers.items()), answer.read()
        except urllib.error.HTTPError as error:
            status, response_headers = error.code, dict(error.headers.items()) if error.headers else {}
            try:
                payload = error.read()
            except OSError:
                payload = b""
        except (urllib.error.URLError, OSError, ValueError):
            raise ServerError(f"{where} could not reach the server.", 0) from None
        lowered = {key.lower(): value for key, value in response_headers.items()}
        location = lowered.get("location")
        if 300 <= status < 400 and location is not None:
            # A write is never repeated elsewhere: its method and its body go to the URL it named, once.
            if method.upper() not in READS:
                raise ServerError(f"{where} was redirected, and a write never follows a redirect.", status)
            if hop >= MAX_REDIRECTS:
                raise ServerError(f"{where} redirected too often.", 0)
            try:
                following = urllib.parse.urljoin(current, location)
                origin_of(following)
            except ValueError:
                raise ServerError(f"{where} was redirected to an address that is not a URL.", 0) from None
            problem = redirect_problem(current, following)
            if problem is not None:
                raise ServerError(f"{where} {problem}", status)
            # GitHub's storage refuses a credential, and no other origin is sent one: once a read
            # leaves its origin, it carries none for the rest of the way.
            if origin_of(following) != origin_of(current):
                with_credential = False
            current, hop = following, hop + 1
            continue
        if accept_404 and status == 404:
            return Response(status, lowered, b"")
        if not 200 <= status < 300:
            code = _validation_code(payload) if status == 422 else None
            raise ServerError(f"{where} failed with HTTP {status}.", status, code)
        return Response(status, lowered, payload)


def repository_route(repository: str, route: str) -> str:
    return f"/repos/{repository}{route}"


def api(github: GitHub, method: str, route: str, payload: object | None = None, *,
        accept_404: bool = False, repository: str | None = None) -> object | None:
    """A JSON call to the API. A 404 (with `accept_404`) and a 204 return None."""
    url = f"{github.api_url}{repository_route(repository or github.repository, route)}"
    response = request(github, method, url, json_body=payload, accept_404=accept_404)
    if response.status in (404, 204) or not response.data:
        return None
    return response.json()


def _next_page(github: GitHub, response: Response) -> str | None:
    link = response.headers.get("link")
    if not link:
        return None
    for part in link.split(","):
        match = re.search(r'<([^>]+)>\s*;\s*rel="next"', part)
        if match:
            # Only ever the API host: a Link header never sends the credential anywhere else.
            following = match.group(1)
            try:
                return following if origin_of(following) == origin_of(github.api_url) else None
            except ValueError:
                return None
    return None


def pages(github: GitHub, route: str, *, key: str | None = None, anonymous: bool = False) -> list:
    """Every item of a listing, following GitHub's `Link` header. A listing longer than the page
    limit is a failure, never silently cut short."""
    separator = "&" if "?" in route else "?"
    url: str | None = f"{github.api_url}{repository_route(github.repository, route)}{separator}per_page=100"
    items: list = []
    page = 0
    while url is not None:
        if page >= MAX_PAGES:
            raise ServerError(f"GET {_path(url)} has more pages than can be read.", 0)
        response = request(github, "GET", url, anonymous=anonymous)
        body = response.json()
        listed = body if key is None else (body.get(key) if isinstance(body, dict) else None)
        if not isinstance(listed, list):
            raise ServerError(f"GET {_path(url)} did not answer with a list.", 0)
        items.extend(listed)
        url = _next_page(github, response)
        page += 1
    return items


def anonymous_bytes(github: GitHub, url: str) -> bytes:
    """The bytes of a published release's download, read without a credential. The URL must be on
    this GitHub's web or API host; its redirect may lead only to an approved download origin."""
    try:
        origin = origin_of(url)
    except ValueError:
        raise ServerError("A download address is not a URL.", 0) from None
    if origin not in (origin_of(github.server_url), origin_of(github.api_url)):
        raise ServerError(f"GET {_path(url)} is not a download from this GitHub, so it is not read.", 0)
    return request(github, "GET", url, accept="application/octet-stream", anonymous=True).data


# ---------------------------------------------------------------------------------------------------
# Releases
# ---------------------------------------------------------------------------------------------------


def list_releases(github: GitHub, *, anonymous: bool = False) -> list[dict]:
    """Every release this credential can see: drafts only with write access."""
    return [entry for entry in pages(github, "/releases", anonymous=anonymous) if isinstance(entry, dict)]


def release_by_id(github: GitHub, release_id: int) -> dict | None:
    found = api(github, "GET", f"/releases/{release_id}", accept_404=True)
    return found if isinstance(found, dict) else None


def asset_bytes(github: GitHub, asset_id: int) -> bytes:
    """An asset's bytes, through the API: a draft's assets are not downloadable by URL."""
    url = f"{github.api_url}{repository_route(github.repository, f'/releases/assets/{asset_id}')}"
    return request(github, "GET", url, accept="application/octet-stream").data


def upload_asset(github: GitHub, release_id: int, name: str, data: bytes) -> dict:
    """Uploads one asset. The upload URL comes from the configured upload host and this repository,
    never from a URL an answer suggested."""
    route = repository_route(github.repository, f"/releases/{release_id}/assets")
    url = f"{github.uploads_url}{route}?name={urllib.parse.quote(name)}"
    answer = request(github, "POST", url, body=data, content_type="application/octet-stream").json()
    if not isinstance(answer, dict):
        raise ServerError(f"POST {route} did not answer with the asset.", 0)
    return answer


def delete_asset(github: GitHub, asset_id: int) -> None:
    """Deletes one asset of a draft. GitHub refuses it for an immutable release."""
    api(github, "DELETE", f"/releases/assets/{asset_id}")


# ---------------------------------------------------------------------------------------------------
# main's protection, and CI evidence by identity (0108 §3)
# ---------------------------------------------------------------------------------------------------


@dataclass(frozen=True)
class RequiredCheck:
    context: str
    integration_id: int | None


RULE_FIELDS = ("type", "parameters", "ruleset_id", "ruleset_source_type", "ruleset_source")


def main_protection(github: GitHub) -> tuple[list[dict], list[RequiredCheck]]:
    """The active rules that cover `main`, as `rules/branches/main` states them (each with only the
    fields Ekklesia's release manifest records), and the status checks they require."""
    listed = api(github, "GET", "/rules/branches/main") or []
    rules = [{key: rule[key] for key in RULE_FIELDS if key in rule}
             for rule in (listed if isinstance(listed, list) else []) if isinstance(rule, dict)]
    return rules, required_checks_of(rules)


def required_checks(github: GitHub) -> list[RequiredCheck]:
    """The status checks the active rules covering `main` require."""
    return main_protection(github)[1]


def required_checks_of(rules: list[dict]) -> list[RequiredCheck]:
    found: dict[str, RequiredCheck] = {}
    for rule in rules:
        if rule.get("type") != "required_status_checks":
            continue
        parameters = _mapping(rule.get("parameters"))
        for check in parameters.get("required_status_checks") or []:
            if not isinstance(check, dict) or not isinstance(check.get("context"), str):
                continue
            integration = check.get("integration_id")
            found[check["context"]] = RequiredCheck(
                check["context"], integration if isinstance(integration, int) and not isinstance(integration, bool) else None)
    return sorted(found.values(), key=lambda check: check.context)


def _checks_on(github: GitHub, sha: str, required: list[RequiredCheck], event: str, branch: str | None,
               runs: dict[int, dict | None]) -> tuple[list[dict], list[str], bool]:
    """The required checks on `sha`, counted only when the GitHub Actions app ran them for a workflow
    run of ci.yml of the expected event on this very commit (and, for a push, on main). A check of the
    same name from anything else is not counted. Returns what passed, what is missing, and whether a
    required check failed."""
    every = pages(github, f"/commits/{sha}/check-runs?filter=all", key="check_runs")

    def workflow_run_of(suite: object) -> dict | None:
        if not isinstance(suite, int):
            return None
        if suite not in runs:
            found = pages(github, f"/actions/runs?check_suite_id={suite}", key="workflow_runs")
            runs[suite] = found[0] if len(found) == 1 and isinstance(found[0], dict) else None
        return runs[suite]

    passed: list[dict] = []
    missing: list[str] = []
    failed = False
    for check in required:
        if check.integration_id is not None and check.integration_id != GITHUB_ACTIONS_APP_ID:
            missing.append(f'main requires "{check.context}" from app {check.integration_id}; a release '
                           f"counts only checks the GitHub Actions app ran for {CI_WORKFLOW}.")
            continue
        candidates: list[tuple[dict, dict]] = []
        for run in every:
            if not isinstance(run, dict) or run.get("name") != check.context:
                continue
            if (run.get("app") or {}).get("id") != GITHUB_ACTIONS_APP_ID or run.get("head_sha") != sha:
                continue
            workflow = workflow_run_of((run.get("check_suite") or {}).get("id"))
            if (workflow is None
                    or re.sub(r"@.*$", "", str(workflow.get("path", ""))) != CI_WORKFLOW
                    or workflow.get("event") != event
                    or workflow.get("head_sha") != sha
                    or (branch is not None and workflow.get("head_branch") != branch)):
                continue
            candidates.append((run, workflow))
        # The latest attempt decides.
        candidates.sort(key=lambda pair: pair[0].get("id", 0), reverse=True)
        if not candidates:
            missing.append(f'"{check.context}" has no {event} run of {CI_WORKFLOW}')
            continue
        run, workflow = candidates[0]
        if run.get("status") != "completed" or run.get("conclusion") != "success":
            if run.get("conclusion") in FAILED_CONCLUSIONS:
                failed = True
            state = run.get("conclusion") if run.get("status") == "completed" else run.get("status")
            missing.append(f'"{check.context}" is {state}')
            continue
        passed.append({"name": check.context, "checkRunId": run.get("id"), "conclusion": "success",
                       "workflowRunId": workflow.get("id"), "event": workflow.get("event"), "headSha": sha})
    return passed, missing, failed


def ci_verdict(github: GitHub, sha: str, required: list[RequiredCheck],
               tree_of: Callable[[str], str | None]) -> tuple[dict | None, str | None, list[str]]:
    """Has CI passed on `sha`, the commit being released (0108 §3, Ekklesia ADR 0071)?

    Normally main's push run on that commit says so. A commit whose tree is byte-identical to the head
    of the pull request merged as it is exactly what that pull request's run tested, so that run counts
    too, under the same identity rule, as long as the push run has not failed: a failed push run on
    identical files is a contradiction to investigate, never something to override.

    Returns the evidence, a description of it, and the problems."""
    if not required:
        return None, None, ["main has no required status checks to read, so the release cannot tell whether CI passed."]
    runs: dict[int, dict | None] = {}
    short = sha[:8]
    passed, missing, failed = _checks_on(github, sha, required, "push", "main", runs)
    if not missing:
        return {"kind": "push", "commit": sha, "checkedCommit": sha, "checks": passed}, f"main's push run on {short}", []
    problems = [f"CI has not passed on {short}: {'; '.join(missing)}."]
    if failed:
        return None, None, problems
    tree = tree_of(sha)
    for pull in pages(github, f"/commits/{sha}/pulls"):
        if not isinstance(pull, dict):
            continue
        merged = pull.get("merged") is True or isinstance(pull.get("merged_at"), str)
        head = (pull.get("head") or {}).get("sha")
        if not merged or (pull.get("base") or {}).get("ref") != "main" or not isinstance(head, str):
            continue
        if pull.get("merge_commit_sha") != sha and head != sha:
            continue
        if tree is None or tree_of(head) != tree:
            continue
        theirs, theirs_missing, _ = _checks_on(github, head, required, "pull_request", None, runs)
        if not theirs_missing:
            return ({"kind": "pull_request", "commit": sha, "checkedCommit": head,
                     "pullRequest": pull.get("number"), "checks": theirs},
                    f"pull request #{pull.get('number')}'s own run on {head[:8]}, whose files are exactly {short}'s",
                    [])
    return None, None, problems


def api_tree_of(github: GitHub, commit: str) -> str | None:
    """A commit's tree, through the API: a pull request's head need not be in this checkout."""
    try:
        found = api(github, "GET", f"/git/commits/{commit}", accept_404=True)
    except ServerError:
        return None
    tree = (found or {}).get("tree") if isinstance(found, dict) else None
    sha = tree.get("sha") if isinstance(tree, dict) else None
    return sha if isinstance(sha, str) else None


# ---------------------------------------------------------------------------------------------------
# Rulesets: would one stop the release App before anything is written (0108 §4)?
# ---------------------------------------------------------------------------------------------------


def ref_pattern_matches(pattern: str, ref: str, default_branch: str = "main") -> bool:
    """A ruleset ref pattern, as GitHub documents it: `*` stops at `/`, `**` does not."""
    if pattern == "~ALL":
        return True
    if pattern == "~DEFAULT_BRANCH":
        return ref == f"refs/heads/{default_branch}"
    expression = ""
    index = 0
    while index < len(pattern):
        character = pattern[index]
        if character == "*" and pattern[index + 1:index + 2] == "*":
            expression += ".*"
            index += 2
            continue
        expression += "[^/]*" if character == "*" else "[^/]" if character == "?" else re.escape(character)
        index += 1
    return re.fullmatch(expression, ref) is not None


def _blocks_creation(rule: dict) -> bool:
    """Rules that stop a new ref from being created by anyone who cannot bypass them."""
    kind = rule.get("type")
    if kind in ("creation", "required_signatures", "required_deployments"):
        return True
    if kind == "required_status_checks":
        parameters = _mapping(rule.get("parameters"))
        return parameters.get("do_not_enforce_on_create") is not True
    return False


def ruleset_verdict(github: GitHub, refs: list[str], *, self_app: bool,
                    app_id: int | None) -> tuple[list[str], list[str]]:
    """Whether an active ruleset would stop the release App creating `refs` (the release branch and
    the tag). With the App's own token GitHub says whether the caller can bypass; with another token
    the bypass list is read when it is visible (to administrators only), and otherwise the question is
    left to `record`, which is the proof. Unreadable rulesets are a warning, never a pass.

    Returns the problems and the warnings."""
    problems: list[str] = []
    warnings: list[str] = []
    try:
        listed = pages(github, "/rulesets?includes_parents=true")
    except ServerError:
        return problems, ["The repository's rulesets could not be read."]
    for summary in listed:
        if not isinstance(summary, dict) or summary.get("enforcement") != "active":
            continue
        try:
            ruleset = api(github, "GET", f"/rulesets/{summary.get('id')}")
        except ServerError:
            ruleset = None
        if not isinstance(ruleset, dict):
            warnings.append(f'Ruleset "{summary.get("name")}" could not be read.')
            continue
        names = ((ruleset.get("conditions") or {}).get("ref_name") or {})
        include, exclude = names.get("include") or [], names.get("exclude") or []
        # A ruleset governs one kind of ref: `~ALL` in a tag ruleset is every tag, never a branch.
        kind = "refs/tags/" if ruleset.get("target") == "tag" else "refs/heads/"
        covered = [ref for ref in refs if ref.startswith(kind)
                   and any(ref_pattern_matches(pattern, ref) for pattern in include)
                   and not any(ref_pattern_matches(pattern, ref) for pattern in exclude)]
        if not covered or not any(_blocks_creation(rule) for rule in ruleset.get("rules") or [] if isinstance(rule, dict)):
            continue
        named = f'Ruleset "{ruleset.get("name")}" restricts creating {" and ".join(covered)}'
        if self_app and ruleset.get("current_user_can_bypass") is not None:
            if ruleset.get("current_user_can_bypass") != "always":
                problems.append(f"{named}, and this credential cannot bypass it.")
            continue
        if ruleset.get("bypass_actors") is not None and app_id is not None:
            bypasses = any(actor.get("actor_type") == "Integration" and actor.get("actor_id") == app_id
                           for actor in ruleset["bypass_actors"] if isinstance(actor, dict))
            if not bypasses:
                problems.append(f"{named}, and the release App is not a bypass actor.")
            continue
        warnings.append(f"{named}; whether the release App may bypass it is proved when it records.")
    return problems, warnings
