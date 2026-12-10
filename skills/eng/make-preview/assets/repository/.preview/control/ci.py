"""The vendored workflow's entry points: `fly`, `shoot`, `post`, `destroy`, `archive`, and `sweep`. Each reads GitHub's
event and the trusted outputs of the jobs before it, and every one runs this default-branch copy, never the pull
request's."""
from __future__ import annotations

import json
import os
import secrets
import sys
import tempfile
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


def release(gh: GitHub, fly: Fly, repository: Repository, plan: Plan, run: Run, values: str = "") -> DeploymentResult:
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
            allowed = test_values(values, repository, drop_unallowed=True)
        except Invalid as e:
            return Failure("deploy", str(e))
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


def mask(values: str) -> None:
    """Hide each test value in the run's log: GitHub masks a secret as a whole, not the values inside its JSON."""
    try:
        data = json.loads(values) if values.strip() else {}
    except ValueError:
        return
    for value in data.values() if isinstance(data, dict) else ():
        for line in str(value).splitlines():
            if line.strip():
                print(f"::add-mask::{line.replace('%', '%25')}")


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


def _fly(env: dict) -> Fly:
    binary = env.get("FLYCTL") or install_flyctl(tempfile.mkdtemp(prefix="flyctl-"))
    return Fly(env["FLY_API_TOKEN"], binary)


def main(argv: list[str] | None = None, env: dict | None = None) -> int:
    env = dict(os.environ) if env is None else env
    command = (argv if argv is not None else sys.argv[1:])[0]
    event = _event(env)
    repo_id = int((event.get("repository") or {}).get("id") or env.get("GITHUB_REPOSITORY_ID") or 0)
    repository = read_repository(CONTROL / "repository.json", repo_id, env["GITHUB_REPOSITORY"], env.get("WORKFLOW_SHA", ""))
    gh = GitHub(env.get("GH_TOKEN", ""), env["GITHUB_REPOSITORY"], env.get("GITHUB_API_URL", "https://api.github.com"))
    run = _run(env)
    if command == "fly":
        pull = _pull(event)
        planned = prepare(gh, pull, repository, bool(env.get("FLY_API_TOKEN")))
        values = env.get("PREVIEW_TEST_VALUES", "")
        mask(values)
        result = release(gh, _fly(env), repository, planned, run, values) if isinstance(planned, Plan) else planned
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
        destroyed = cleanup.destroy(gh, _fly(env), repository, number)
        output({"destroyed": "true" if destroyed else "false"}, env)
        print(f"the preview of #{number} {'is gone' if destroyed else 'stays: the pull request is open'}")
        return 0
    if command == "archive":
        post.archive(gh, number, run)
        return 0
    if command == "sweep":
        default = (event.get("repository") or {}).get("default_branch") or "main"
        swept = cleanup.sweep(gh, _fly(env), repository, cleanup.dispatcher(gh, default))
        print(f"dispatched a destroy for {', '.join(f'#{n}' for n in swept) or 'no pull request'}")
        return 0
    print(f"ci.py: unknown command {command}", file=sys.stderr)
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
