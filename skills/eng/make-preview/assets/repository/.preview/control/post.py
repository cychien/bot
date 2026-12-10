"""The one writer of what a pull request shows about its preview: the Deployment (record_release, in the fly job), the
screenshots under refs/pr-assets/ and the sticky `## Preview` comment (publish, in the boot job), and their close
(archive)."""
from __future__ import annotations

import base64
import re
import urllib.parse
from pathlib import Path

import conventions
from contracts import TEST_SECRET_PREFIX, Evidence, Failure, Publication, Pull, Released, Repository, Reviewed, Run, Skipped
from github_api import GitHub, GitHubError

COMMENT_MARK = "<!-- land-preview:comment v1 -->"
LINK_MARK = "<!-- land-preview:link -->"
ACTIONS_LOGIN = "github-actions[bot]"
PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
MAX_PNG_BYTES = 8 << 20
MARKDOWN = re.compile(r"([\\`*_{}\[\]()<>#+!|~])")
SKIP_NOTES = {
    "fork": "No preview: this pull request comes from a fork, and a fork's pull request gets no deploy token.",
    "missing-secret": ("No preview: this repository has no Fly token, neither a `PREVIEW_FLY_TOKEN` secret nor a `gateway` in "
                       "`.preview/control/repository.json`, so nothing was deployed."),
    "stacked": ("No preview yet: this pull request is stacked on another branch, and its preview deploys once the layers below it "
                "merge and it is based on the default branch."),
    "docs": "No preview: this head changes documentation only.",
}
STALE_SETUP = ("If this pull request did not cause the failure, the preview's setup has fallen behind the app: run `/make-preview` "
               "(or `skit make-preview status`) to bring `.preview/` up to date.")


def escape(text: str) -> str:
    return MARKDOWN.sub(r"\\\1", text.replace("\n", " "))


def url(text: str) -> str:
    """`text` as a Markdown link target: brackets, parentheses, angle brackets, and spaces percent-encoded, and `&` as
    an entity, so no character reference in a page path decodes to something else."""
    return urllib.parse.quote(text, safe=":/?#&=%~+,;@!$'*").replace("&", "&amp;")


def environment(number: int) -> str:
    return f"{conventions.ENVIRONMENT_PREFIX}{number}"


def payload(pull: Pull, run: Run, result: Released | Skipped | Failure) -> dict:
    return {"version": 1, "pull_request": pull.number, "head": pull.head, "run_id": run.id, "run_attempt": run.attempt,
            "skipped": result.reason if isinstance(result, Skipped) else None,
            "targets": [{"name": t.name, "url": t.origin} for t in result.targets] if isinstance(result, Released) else []}


def record_release(gh: GitHub, pull: Pull, result: Released | Skipped | Failure, run: Run, landing_url: str | None = None) -> None:
    """The exact head's transient Deployment and its one status: success with the reviewer's landing URL once every
    target is healthy, failure with the stage, or inactive with a fork or missing-secret skip. A retry of the same run
    attempt resumes its own Deployment. Docs-only and obsolete heads get none."""
    if isinstance(result, Skipped) and result.reason not in conventions.SKIP_REASONS:
        return
    env = environment(pull.number)
    found = gh.ok("GET", f"deployments?sha={pull.head}&environment={urllib.parse.quote(env, safe='')}&task={conventions.TASK}&per_page=100")
    mine = next((d for d in found if (d.get("creator") or {}).get("login") == ACTIONS_LOGIN and isinstance(d.get("payload"), dict)
                 and d["payload"].get("run_id") == run.id and d["payload"].get("run_attempt") == run.attempt), None)
    if mine is None:
        mine = gh.ok("POST", "deployments", {
            "ref": pull.head, "task": conventions.TASK, "environment": env, "auto_merge": False, "required_contexts": [],
            "payload": payload(pull, run, result), "transient_environment": True, "production_environment": False,
            "description": f"Preview of {pull.head[:12]}"}, expect=(201,))
    if isinstance(result, Released):
        state, description = "success", f"Ready at {result.revision}"
    elif isinstance(result, Failure):
        state, description = "failure", f"{result.stage}: {result.summary}"
    else:
        state, description = "inactive", f"no preview: {result.reason}"
    gh.ok("POST", f"deployments/{mine['id']}/statuses", {
        "state": state, "description": description[:140], "log_url": run.url, "auto_inactive": False,
        **({"environment_url": landing_url} if state == "success" and landing_url else {})}, expect=(201,))


def store_images(gh: GitHub, pull: Pull, run: Run, files: dict[str, bytes]) -> str:
    """The commit that holds exactly `files`, parentless, under refs/pr-assets/<pr>/<head>/<run>-<attempt>, which no
    clone of a branch fetches. A ref a retry already wrote counts only when its tree is this one."""
    ref = f"refs/pr-assets/{pull.number}/{pull.head}/{run.id}-{run.attempt}"
    entries = []
    for name, data in sorted(files.items()):
        blob = gh.ok("POST", "git/blobs", {"content": base64.b64encode(data).decode(), "encoding": "base64"}, expect=(201,))
        entries.append({"path": name, "mode": "100644", "type": "blob", "sha": blob["sha"]})
    tree = gh.ok("POST", "git/trees", {"tree": entries}, expect=(201,))["sha"]

    def existing() -> str | None:
        status, found = gh.call("GET", f"git/ref/{ref[len('refs/'):]}")
        if status != 200 or not isinstance(found, dict):
            return None
        sha = found["object"]["sha"]
        if gh.ok("GET", f"git/commits/{sha}")["tree"]["sha"] != tree:
            raise GitHubError(f"{ref} already holds other screenshots")
        return sha

    sha = existing()
    if sha is not None:
        return sha
    commit = gh.ok("POST", "git/commits", {"message": f"Preview screenshots of #{pull.number} at {pull.head[:12]}",
                                           "tree": tree, "parents": []}, expect=(201,))
    status, _ = gh.call("POST", "git/refs", {"ref": ref, "sha": commit["sha"]})
    if status == 201:
        return commit["sha"]
    sha = existing()
    if sha is None:
        raise GitHubError(f"could not write {ref}: HTTP {status}")
    return sha


def read_artifact(artifact_dir: Path, evidence: Evidence) -> dict[str, bytes]:
    """The PNGs the evidence names, from the one zip this run's capture job uploaded, and nothing else in it."""
    zips = sorted(artifact_dir.glob("*.zip")) if artifact_dir.is_dir() else []
    wanted = {str(s.png) for s in (*evidence.named, *evidence.smoke)}
    if not wanted:
        return {}
    if len(zips) != 1:
        raise GitHubError("the screenshots did not reach this job")
    import zipfile

    out: dict[str, bytes] = {}
    with zipfile.ZipFile(zips[0]) as archive:
        names = {info.filename: info for info in archive.infolist() if not info.is_dir()}
        if set(names) - wanted:
            raise GitHubError("the screenshot archive holds files the capture did not name")
        for name in wanted:
            info = names.get(name)
            if info is None or info.file_size > MAX_PNG_BYTES:
                raise GitHubError(f"the screenshot {name} is missing or too large")
            data = archive.read(info)
            if not data.startswith(PNG_SIGNATURE):
                raise GitHubError(f"the screenshot {name} is not a PNG")
            out[name] = data
    return out


def comment(slug: str, pull: Pull, result: Publication, run: Run, assets: str | None) -> str | None:
    """The sticky comment's body for this outcome, or None when this head shows nothing (obsolete)."""
    lines = [COMMENT_MARK, "## Preview", ""]
    head = f"`{pull.head[:12]}`"
    if isinstance(result, Skipped):
        if result.reason == "obsolete":
            return None
        if result.reason == "not-requested":
            return "\n".join([*lines, f"No preview: {escape(result.note)}"])
        return "\n".join([*lines, SKIP_NOTES[result.reason]])
    if isinstance(result, Failure):
        lines += [f"The preview of {head} failed at **{result.stage}**: {escape(result.summary)}",
                  "", f"[The run]({run.url}) has the details. The next push deploys it again."]
        return "\n".join([*lines, "", STALE_SETUP] if result.stage not in ("request", "token") else lines)
    evidence = result.evidence
    lines += [f"**[Open the preview]({url(evidence.landing_url)})** - built from {head} ([run]({run.url})) {LINK_MARK}", ""]
    if result.released.waiting:
        secrets = ", ".join(f"`{TEST_SECRET_PREFIX}{key}`" for key in result.released.waiting)
        lines += [f"Switched off until the repository has its secret: {secrets}. Set it from `.env.preview` with "
                  "`gh secret set -f .env.preview`; the next push uses it.", ""]
    if evidence.failures:
        lines += ["The preview is up, but these pages failed in the browser:", "",
                  *(f"- {escape(failure)}" for failure in evidence.failures), "", STALE_SETUP, ""]

    def image(shot) -> str:
        return f"![{escape(shot.name)}](https://github.com/{slug}/raw/{assets}/{shot.png})"

    for shot in evidence.named:
        lines += [f"**{escape(shot.name)}**", "", image(shot), ""]
    if evidence.smoke:
        lines += [f"<details><summary>Every page the check opened ({len(evidence.smoke)})</summary>", "",
                  *(f"{escape(shot.name)}\n\n{image(shot)}\n" for shot in evidence.smoke), "</details>"]
    return "\n".join(lines).rstrip() + "\n"


def sticky(gh: GitHub, number: int) -> dict | None:
    for item in gh.pages(f"issues/{number}/comments"):
        if (item.get("user") or {}).get("login") == ACTIONS_LOGIN and str(item.get("body", "")).startswith(COMMENT_MARK):
            return item
    return None


def write_comment(gh: GitHub, number: int, body: str) -> None:
    found = sticky(gh, number)
    if found is None:
        gh.ok("POST", f"issues/{number}/comments", {"body": body}, expect=(201,))
    elif found.get("body") != body:
        gh.ok("PATCH", f"issues/comments/{found['id']}", {"body": body})


def publish(gh: GitHub, repository: Repository, pull: Pull, result: Publication, run: Run,
            artifact_dir: Path) -> int:
    """Store the screenshots and write the comment for this head; the exit code of `preview/boot`: 0 for a reviewed
    preview with no failure or a skip, 1 otherwise. A head the pull request moved from writes nothing."""
    live = gh.ok("GET", f"pulls/{pull.number}")
    current = live.get("state") == "open" and live["head"]["sha"] == pull.head
    if isinstance(result, Reviewed) and current:
        try:
            files = read_artifact(artifact_dir, result.evidence)
            assets = store_images(gh, pull, run, files) if files else None
        except GitHubError as e:
            result = Failure("publish", str(e))
            assets = None
    else:
        assets = None
    body = comment(repository.slug, pull, result, run, assets)
    if current and body is not None:
        write_comment(gh, pull.number, body)
    if isinstance(result, Skipped):
        return 0
    return 1 if isinstance(result, Failure) or result.evidence.failures else 0


def archive(gh: GitHub, number: int, run: Run) -> None:
    """After the destroy: every Deployment of the closed pull request turns inactive, and the comment's link says the
    preview is gone while its screenshots stay."""
    if gh.ok("GET", f"pulls/{number}").get("state") != "closed":
        return
    for deployment in gh.ok("GET", f"deployments?environment={urllib.parse.quote(environment(number), safe='')}&task={conventions.TASK}&per_page=100"):
        latest = gh.ok("GET", f"deployments/{deployment['id']}/statuses?per_page=1")
        if latest and latest[0].get("state") != "inactive":
            gh.ok("POST", f"deployments/{deployment['id']}/statuses", {
                "state": "inactive", "description": "The pull request closed; its preview was destroyed.", "log_url": run.url},
                expect=(201,))
    found = sticky(gh, number)
    if found is None:
        return
    body = "\n".join("The preview was destroyed when this pull request closed; the screenshots below stay."
                     if LINK_MARK in line else line for line in str(found["body"]).split("\n"))
    if body != found["body"]:
        gh.ok("PATCH", f"issues/comments/{found['id']}", {"body": body})
