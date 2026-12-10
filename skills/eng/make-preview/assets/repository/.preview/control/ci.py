"""The vendored workflow's entry points: `fly`, `shoot`, `post`, `destroy`, `archive`, and `sweep`. Each reads GitHub's
event and the trusted outputs of the jobs before it, and every one runs this default-branch copy, never the pull
request's."""
from __future__ import annotations

import json
import os
import secrets
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Callable, Mapping
from pathlib import Path

import cleanup
import conventions
import deploy
import post
import preview_request
from contracts import (DeploymentResult, Evidence, Failure, Invalid, Plan, Publication, Pull, Released, Repository, Reviewed,
                       Run, Skipped, StageFailure, check_request, evidence_from_json, evidence_json, plan_from_json, plan_json,
                       declared_keys, read_app, read_repository, result_from_json, result_json, test_values)
from fly import Fly, install_flyctl
from github_api import GitHub

CONTROL = Path(__file__).resolve().parent
NO_REQUEST = ("the pull request does not say whether it gets a preview: `land next --shot <path>` or `--no-preview \"<reason>\"` "
              "writes the request into its description")


def prepare(gh: GitHub, pull: Pull, repository: Repository, fly_available: bool) -> Plan | Skipped | Failure:
    """What this push needs, read from the open pull request itself: nothing for an old head, a fork, a change to docs
    alone, a repository with no token, the owner's no-review or no-preview label, or a request for no preview; else its
    request, which a code change must have."""
    pr = gh.ok("GET", f"pulls/{pull.number}")
    if pr.get("state") != "open" or pr["head"]["sha"] != pull.head:
        return Skipped("obsolete")
    if pull.head_repo_id != repository.id:
        return Skipped("fork")
    listed = gh.pages(f"pulls/{pull.number}/files")
    files = tuple(name for item in listed for name in (item.get("filename"), item.get("previous_filename")) if name)
    if len(listed) >= int(pr.get("changed_files") or 0) and conventions.docs_only(files):
        return Skipped("docs")
    if not fly_available:
        return Skipped("missing-secret")
    waived = [label["name"] for label in pr.get("labels") or () if label.get("name") in conventions.OWNER_NO_PREVIEW]
    if waived:
        return Skipped("not-requested", f"the owner waived it ({waived[0]})")
    try:
        request = preview_request.from_body(pr.get("body") or "")
    except ValueError as e:
        return Failure("request", f"the description's preview request is unreadable: {e}")
    if request is None:
        return Failure("request", NO_REQUEST)
    if isinstance(request.evidence, preview_request.NoPreview):
        return Skipped("not-requested", request.evidence.reason)
    return Plan(pull, request, repository.browser_test_origins)


def release(gh: GitHub, fly: Fly, repository: Repository, plan: Plan, run: Run, found: Mapping[str, object]) -> DeploymentResult:
    def still_current() -> bool:
        live = gh.ok("GET", f"pulls/{plan.pull.number}")
        return live.get("state") == "open" and live["head"]["sha"] == plan.pull.head

    try:
        tree = deploy.extract(gh.raw(f"tarball/{plan.pull.head}", "application/vnd.github+json"),
                              Path(tempfile.mkdtemp(prefix="preview-tree-")), strip_top=True)
        try:
            declaration = read_app(tree, repository, pending_keys=declared_keys(tree))
            check_request(declaration, plan.request, repository.limits)
        except Invalid as e:
            return Failure("build", str(e))
        try:
            allowed = test_values(found, repository)
        except Invalid as e:
            return Failure("deploy", str(e))
        mask(allowed)
        return deploy.deploy(repository, plan, declaration, tree, run, fly, still_current, test_values=allowed)
    except StageFailure as e:
        return Failure(e.stage, e.summary)
    except deploy.Obsolete:
        return Skipped("obsolete")


def publication(result: DeploymentResult, evidence: Evidence | None, shoot_ok: bool) -> Publication:
    """What the boot job reports: a skip or a failure as it came, else the release with the browser's evidence of this
    same revision. A browser job that did not finish is a failure of the browser stage."""
    if not isinstance(result, Released):
        return result
    if evidence is None or not shoot_ok:
        return Failure("browser", "the browser job did not finish; the run's log says where it stopped")
    if evidence.revision != result.revision:
        return Failure("browser", f"the screenshots are of revision {evidence.revision}, not {result.revision}")
    return Reviewed(result, evidence)


def mask(values: Mapping[str, str]) -> None:
    for value in values.values():
        print(f"::add-mask::{value.replace('%', '%25')}")


def repository_secrets(env: dict) -> dict:
    """The fly job's `toJSON(secrets)`, read from the file its step wrote, which is deleted at once, and its path taken out
    of the environment, so no child process finds either."""
    path = env.pop("PREVIEW_SECRETS_FILE", "") or ""
    os.environ.pop("PREVIEW_SECRETS_FILE", None)
    if not path:
        return {}
    try:
        text = Path(path).read_text(encoding="utf-8")
        found = json.loads(text) if text.strip() else {}
    except (OSError, ValueError):
        return {}
    finally:
        Path(path).unlink(missing_ok=True)
    return found if isinstance(found, dict) else {}


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """urllib carries Authorization across a redirect to another origin; a bearer here goes to one origin or nowhere."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


OPEN = urllib.request.build_opener(_NoRedirect).open


def fly_token(env: Mapping[str, str], repository: Repository, opener: Callable = OPEN) -> str:
    """The previews organization's token: the PREVIEW_FLY_TOKEN secret when the repository holds one, else the gateway's
    answer to this run's GitHub Actions identity, masked before anything could print it. Raises StageFailure("token")."""
    if env.get("FLY_API_TOKEN"):
        return env["FLY_API_TOKEN"]
    url, bearer = env.get("ACTIONS_ID_TOKEN_REQUEST_URL"), env.get("ACTIONS_ID_TOKEN_REQUEST_TOKEN")
    if not (repository.gateway and url and bearer):
        raise StageFailure("token", "no PREVIEW_FLY_TOKEN secret, and no gateway in repository.json or no id-token permission")
    audience = urllib.parse.quote(repository.gateway, safe="")
    sent = [bearer]
    try:
        with opener(urllib.request.Request(f"{url}&audience={audience}", headers={"Authorization": f"Bearer {bearer}"}), timeout=30) as r:
            identity = json.load(r)["value"]
        print(f"::add-mask::{identity}")
        sent.append(identity)
        ask = urllib.request.Request(f"{repository.gateway}/v1/fly/preview-token", data=b"", method="POST",
                                     headers={"Authorization": f"Bearer {identity}", "User-Agent": "land-preview"})
        with opener(ask, timeout=30) as r:
            token = json.load(r)["token"]
    except urllib.error.HTTPError as e:
        raise StageFailure("token", _without(f"the gateway refused the token: HTTP {e.code} {_error(e)}".rstrip(), sent)) from None
    except (OSError, ValueError, KeyError, TypeError) as e:
        raise StageFailure("token", _without(f"no token from the gateway: {e}", sent)) from None
    if not isinstance(token, str) or not token:
        raise StageFailure("token", "the gateway answered with no token")
    print(f"::add-mask::{token}")
    return token


def _without(summary: str, sent: list[str]) -> str:
    """The summary goes into the pull request's comment and Deployment: never with a credential the server echoed back."""
    for value in sent:
        if isinstance(value, str) and value:
            summary = summary.replace(value, "***")
    return "".join(c if c.isprintable() else " " for c in summary)[:400]


def _error(e: urllib.error.HTTPError) -> str:
    try:
        answer = json.loads(e.read().decode(errors="replace"))
        return ": ".join(str(answer[k]) for k in ("error", "message") if answer.get(k))
    except (OSError, ValueError, AttributeError):
        return ""


def output(values: dict[str, str], env: dict) -> None:
    with open(env["GITHUB_OUTPUT"], "a", encoding="utf-8") as f:
        for name, value in values.items():
            delimiter = f"EOF_{secrets.token_hex(8)}"
            f.write(f"{name}<<{delimiter}\n{value}\n{delimiter}\n")


def _event(env: dict) -> dict:
    with open(env["GITHUB_EVENT_PATH"], encoding="utf-8") as f:
        return json.load(f)


def _run(env: dict) -> Run:
    return Run(int(env["GITHUB_RUN_ID"]), int(env["GITHUB_RUN_ATTEMPT"]),
               f"{env.get('GITHUB_SERVER_URL', 'https://github.com')}/{env['GITHUB_REPOSITORY']}/actions/runs/{env['GITHUB_RUN_ID']}")


def _pull(event: dict) -> Pull:
    pr = event["pull_request"]
    return Pull(int(pr["number"]), pr["head"]["sha"], int((pr["head"].get("repo") or {}).get("id") or 0), event["action"])


def _fly(env: dict, repository: Repository) -> Fly:
    token = fly_token(env, repository)
    binary = env.get("FLYCTL") or install_flyctl(tempfile.mkdtemp(prefix="flyctl-"))
    return Fly(token, binary)


def main(argv: list[str] | None = None, env: dict | None = None) -> int:
    env = dict(os.environ) if env is None else env
    found = repository_secrets(env)
    command = (argv if argv is not None else sys.argv[1:])[0]
    event = _event(env)
    repo_id = int((event.get("repository") or {}).get("id") or env.get("GITHUB_REPOSITORY_ID") or 0)
    repository = read_repository(CONTROL / "repository.json", repo_id, env["GITHUB_REPOSITORY"], env.get("WORKFLOW_SHA", ""))
    gh = GitHub(env.get("GH_TOKEN", ""), env["GITHUB_REPOSITORY"], env.get("GITHUB_API_URL", "https://api.github.com"))
    run = _run(env)
    if command == "fly":
        pull = _pull(event)
        secret, gateway = bool(env.get("FLY_API_TOKEN")), bool(repository.gateway and env.get("ACTIONS_ID_TOKEN_REQUEST_URL"))
        planned = prepare(gh, pull, repository, secret or gateway)
        result = planned
        if isinstance(planned, Plan):
            try:
                fly = _fly(env, repository)
            except StageFailure as e:
                result = Failure(e.stage, e.summary)
            else:
                result = release(gh, fly, repository, planned, run, found)
        landing = result.landing_url(planned.request) if isinstance(result, Released) and isinstance(planned, Plan) else None
        post.record_release(gh, pull, result, run, landing)
        output({"plan": plan_json(planned) if isinstance(planned, Plan) else "", "result": result_json(result),
                "capture": "true" if isinstance(result, Released) else "false"}, env)
        print(f"preview of {pull.head[:12]}: {result_json(result)}")
        return 0
    if command == "shoot":
        import shoot

        plan, released = plan_from_json(env["PREVIEW_PLAN"]), result_from_json(env["PREVIEW_TARGET"])
        assert isinstance(released, Released)
        evidence = shoot.capture(plan, released, Path(env["PREVIEW_ARTIFACT_DIR"]))
        output({"evidence": evidence_json(evidence)}, env)
        for failure in evidence.failures:
            print(f"failed: {failure}")
        return 0
    if command == "post":
        pull = _pull(event)
        if env.get("PREVIEW_FLY_RESULT") == "success" and env.get("PREVIEW_TARGET"):
            result = result_from_json(env["PREVIEW_TARGET"])
        else:
            result = Failure("deploy", "the deploy job stopped before it finished; the run's log says where")
            post.record_release(gh, pull, result, run)
        evidence = evidence_from_json(env["PREVIEW_EVIDENCE"]) if env.get("PREVIEW_EVIDENCE") else None
        outcome = publication(result, evidence, env.get("PREVIEW_SHOOT_RESULT") == "success")
        code = post.publish(gh, repository, pull, outcome, run, Path(env.get("PREVIEW_ARTIFACT_DIR", "")))
        print(f"preview/boot for {pull.head[:12]}: {'red' if code else 'green'} ({type(outcome).__name__})")
        return code
    number = int((event.get("pull_request") or {}).get("number") or (event.get("inputs") or {}).get("pull_request") or 0)
    if command == "destroy":
        destroyed = cleanup.destroy(gh, _fly(env, repository), repository, number)
        output({"destroyed": "true" if destroyed else "false"}, env)
        print(f"the preview of #{number} {'is gone' if destroyed else 'stays: the pull request is open'}")
        return 0
    if command == "archive":
        post.archive(gh, number, run)
        return 0
    if command == "sweep":
        default = (event.get("repository") or {}).get("default_branch") or "main"
        swept = cleanup.sweep(gh, _fly(env, repository), repository, cleanup.dispatcher(gh, default))
        print(f"dispatched a destroy for {', '.join(f'#{n}' for n in swept) or 'no pull request'}")
        return 0
    print(f"ci.py: unknown command {command}", file=sys.stderr)
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
