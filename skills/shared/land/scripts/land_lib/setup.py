"""`land.py setup`: put the merge gate on one repository, once, and say exactly what changed.

Setup is a diff, not a script: `desired` says what the repository should hold, `read` says what it holds, and `diff`
is the list of changes between them. Without `--apply` the list is printed and nothing is touched. A second run finds
no difference and changes nothing.

It runs with the user's own `gh` login, because every step is an admin call the bot must never be able to make.

Order of `--apply`, chosen so the repository is never left looser than it was found. Setup never disables the ruleset:
  1. repository settings, the workflow token's default, and labels      (harmless alone)
     and, on a public repository, the `land` Actions policy that allows the managed workflow paths to run on their events:
     GitHub blocks `pull_request_target` there by default since 2026-12-02, and the verdict runs on it
  2. the two workflows and the config. On a repository where no active rule blocks a direct push to the default branch, one
     commit with the user's login. Otherwise a pull request the user opens with their own login from `land/setup`,
     auto-merge armed: `land/policy` counts a PR the owner opened and pushed as reviewed by the owner, so it merges when
     its checks pass, under the gate it changes. A second run adopts that PR instead of opening another.
     `land.py preview enable` runs the same steps with the gate already current, so its pull request carries only the
     branch `make-preview prove` passed on (see `setup_previews`)
  3. the ruleset, created or updated, enforcement active, bypass list empty. It requires `preview/boot` only once the
     preview workflow is on the default branch, since until then nothing reports it
  4. for `preview enable`, the secrets the previews need, each from the owner's own logins, never printed. Last, so a
     failure to store one leaves the gate whole
The App's installation is checked, never changed: when it is missing, the report gives the install link.
"""
from __future__ import annotations

import base64
import copy
import dataclasses
import hashlib
import json
import pathlib
import shlex
import subprocess
import time
import urllib.parse
from typing import Callable, Literal, Optional

from . import model, policy, preview_request, workflows
from .setup_previews import Previews, SecretError, secrets_to_store

RULESET_NAME = "land"
ACTIONS_APP_ID = 15368  # GitHub Actions is the source for land/policy and preview/boot.
SETUP_BRANCH = "land/setup"
LABELS = (
    (model.LABEL_PARKED, "b60205", "The agent could not fix it in two rounds; needs the owner"),
    (model.LABEL_NO_REVIEW, "fbca04", "The owner waived their review for this one pull request"),
    (model.LABEL_NO_PREVIEW, "fef2c0", "The owner reviews this one pull request without a preview"),
)
POLICY_API = "2026-03-10"
EVENT_POLICY = {
    "name": RULESET_NAME, "enforcement": "active",
    "conditions": {"workflow_path": {"include": list(model.WORKFLOW_PATHS), "exclude": []}},
    "rules": [{"type": "restrict_action_events", "parameters": {"allowed_events": ["pull_request_review", "pull_request_target", "push"]}}],
}
SETTINGS = (("allow_auto_merge", True), ("delete_branch_on_merge", True), ("allow_squash_merge", True),
            ("allow_merge_commit", False), ("allow_rebase_merge", False))
ACTIONS = (("default_workflow_permissions", "read"), ("can_approve_pull_request_reviews", False))
PULL_REQUEST_RULE = {"required_approving_review_count": 0, "dismiss_stale_reviews_on_push": False, "require_code_owner_review": False,
                     "require_last_push_approval": False, "required_review_thread_resolution": True, "allowed_merge_methods": ["squash"]}
PUSH_BLOCKERS = {"pull_request", "required_status_checks", "update", "required_deployments", "merge_queue"}
ASSETS = pathlib.Path(__file__).resolve().parents[2] / "assets"
POLICY_SOURCE = pathlib.Path(policy.__file__).resolve()
POLICY_MARKER = "{{policy.py}}"
SETUP_NO_PREVIEW = "This updates the land gate's workflows and config only; no page changes."
DESIGN_DIRS = ("styles", "style", "css", "components", "layouts", "layout", "theme", "themes", "design", "public", "static", "assets")
DESIGN_EXTENSIONS = (".css", ".scss", ".sass", ".less", ".styl")
CONTENT_DIRS = ("content", "posts", "_posts", "blog", "articles")
SKIP_DIRS = ("node_modules", ".git", ".github", "vendor", "dist", "build", ".next")


class SetupError(Exception):
    pass


# --- the user's gh login --------------------------------------------------------------------------------------------------


class Gh:
    """`gh api` as the user. `run` is subprocess.run, replaced in tests."""

    def __init__(self, run: Callable = subprocess.run):
        self.run = run

    def call(self, method: str, path: str, body: object = None, accept: Optional[str] = None, version: Optional[str] = None) -> tuple[int, object]:
        args = ["gh", "api", "--method", method, "--include", "-H", "Cache-Control: no-cache", path]
        if version:
            args += ["-H", f"X-GitHub-Api-Version: {version}"]
        if accept:
            args += ["-H", f"Accept: {accept}"]
        if body is not None:
            args += ["--input", "-"]
        done = self.run(args, input=None if body is None else json.dumps(body), capture_output=True, text=True, timeout=120)
        head, _, text = done.stdout.replace("\r\n", "\n").partition("\n\n")
        status_line = head.split("\n", 1)[0]
        if not status_line.startswith("HTTP/"):
            raise SetupError(f"gh api {method} {path} failed: {(done.stderr or done.stdout).strip()[:300]}")
        status = int(status_line.split()[1])
        if "json" in head.lower() and text.strip():
            try:
                return status, json.loads(text)
            except ValueError:
                return status, text
        return status, text

    def ok(self, method: str, path: str, body: object = None, accept: Optional[str] = None, version: Optional[str] = None):
        status, data = self.call(method, path, body, accept, version) if version else self.call(method, path, body, accept)
        if not 200 <= status < 300:
            message = data.get("message") if isinstance(data, dict) else str(data)[:200]
            errors = data.get("errors") if isinstance(data, dict) else None
            raise SetupError(f"{method} {path.split('?')[0]}: HTTP {status} {message}{f' {errors}' if errors else ''}")
        return data

    def pages(self, path: str) -> list:
        joiner = "&" if "?" in path else "?"
        items, page = [], 1
        while True:
            batch = self.ok("GET", f"{path}{joiner}per_page=100&page={page}")
            items += batch
            if len(batch) < 100:
                return items
            page += 1

    def text(self, repo: model.Repo, path: str, ref: str) -> Optional[str]:
        status, data = self.call("GET", f"repos/{repo.slug}/contents/{path}?ref={urllib.parse.quote(ref, safe='')}",
                                 accept="application/vnd.github.raw")
        if status == 404:
            return None
        if status != 200:
            raise SetupError(f"GET {path} at {ref}: HTTP {status}")
        return data if isinstance(data, str) else json.dumps(data)

    def secret(self, repo: model.Repo, name: str, value: str) -> None:
        """Store an Actions secret; the value goes on stdin only."""
        done = self.run(["gh", "secret", "set", name, "--repo", repo.slug], input=value, capture_output=True, text=True, timeout=120)
        if done.returncode:
            raise SetupError(f"gh secret set {name} failed: {(done.stderr or done.stdout).strip()[:300]}")


# --- what setup owns -------------------------------------------------------------------------------------------------------


@dataclasses.dataclass(frozen=True)
class AppStatus:
    installed: Optional[bool]  # None when the gateway could not be asked
    detail: str                # the bot's login, the install instruction, or why the gateway could not be asked


@dataclasses.dataclass(frozen=True)
class SetupPR:
    number: int
    url: str
    node_id: str
    files: tuple[tuple[str, Optional[str]], ...]  # each path setup manages, as the PR's head holds it
    armed: bool
    tree: tuple[tuple[str, str, str], ...] = ()  # (path, mode, sha) of every blob and gitlink of the PR's head
    parent: Optional[str] = None  # the parent of the PR's head commit


@dataclasses.dataclass(frozen=True)
class Found:
    """What the repository holds now, through the user's login."""

    repo: model.Repo
    default_branch: str
    head: str
    private: bool
    owner: str
    paths: tuple[str, ...]
    config_text: Optional[str]
    workflows: tuple[tuple[str, str], ...]
    settings: tuple[tuple[str, object], ...]
    actions: tuple[tuple[str, object], ...]
    ruleset: Optional[dict]
    direct_push: bool
    setup_pr: Optional[SetupPR]
    labels: tuple[tuple[str, str, str], ...]
    app: AppStatus
    event_policy: Optional[dict] = None  # the `land` Actions policy as GitHub holds it; read on a public repository only
    secrets: Optional[frozenset[str]] = None  # the Actions secrets' names, None when GitHub would not list them
    tree: tuple[tuple[str, str, str], ...] = ()  # (path, mode, sha) of every blob and gitlink of the default branch's head


@dataclasses.dataclass(frozen=True)
class Desired:
    config: model.RepoConfig
    files: tuple[tuple[str, str], ...]  # the two workflows and the config, as setup writes them
    settings: tuple[tuple[str, object], ...]
    actions: tuple[tuple[str, object], ...]
    ruleset: dict
    labels: tuple[tuple[str, str, str], ...]
    held: Optional[model.RepoConfig] = None  # the config `files` keeps while `config` waits for the next run: see `staged`
    previews: Optional[Previews] = None
    boot_later: bool = False  # preview/boot stays out of the ruleset until the preview workflow is on the default branch


@dataclasses.dataclass(frozen=True)
class Change:
    what: Literal["settings", "actions", "events", "label", "files", "setup-pr", "secrets", "ruleset"]
    summary: str


@dataclasses.dataclass(frozen=True)
class Audit:
    """`refusals` stop `--apply` until fixed; `notes` are what the user should know before the default token turns
    read and pushes to the default branch need a pull request."""

    refusals: tuple[str, ...] = ()
    notes: tuple[str, ...] = ()


# --- the desired state ----------------------------------------------------------------------------------------------------


def render_workflow(path: str = model.WORKFLOW_PATH) -> str:
    """The workflow at `path` (the verdict or the refresh) from its asset, with the whole text of `policy.py` pasted in at
    its marker, indented for the heredoc. The repository's copies change exactly when the skill's policy does."""
    asset = (ASSETS / path.rsplit("/", 1)[1]).read_text()
    source = POLICY_SOURCE.read_text()
    if "${{" in source:
        raise SetupError("policy.py must not contain an Actions expression opener")
    out = []
    for line in asset.split("\n"):
        if POLICY_MARKER in line:
            indent = line[:len(line) - len(line.lstrip())]
            out += [f"{indent}{src}" if src.strip() else "" for src in source.rstrip("\n").split("\n")]
        else:
            out.append(line)
    return "\n".join(out)


def ruleset(config: model.RepoConfig) -> dict:
    """The ruleset body, built from the config so the two cannot disagree. Approvals are counted and bound to a head by
    land/policy, not by the ruleset, because only some PRs need one, and because the ruleset's stale-review dismissal
    would also drop an approval when the steward only merges the base in."""
    checks = [{"context": check, **({"integration_id": ACTIONS_APP_ID} if check == policy.PREVIEW_CHECK else {})}
              for check in config.checks]
    checks.append({"context": model.CHECK_NAME, "integration_id": ACTIONS_APP_ID})
    return {
        "name": RULESET_NAME, "target": "branch", "enforcement": "active",
        "conditions": {"ref_name": {"include": ["~DEFAULT_BRANCH"], "exclude": []}},
        "bypass_actors": [],
        "rules": [
            {"type": "deletion"},
            {"type": "non_fast_forward"},
            {"type": "pull_request", "parameters": dict(PULL_REQUEST_RULE)},
            {"type": "required_status_checks", "parameters": {
                "strict_required_status_checks_policy": True, "do_not_enforce_on_create": False, "required_status_checks": checks}},
        ],
    }


def desired(config: model.RepoConfig, previews: Optional[Previews] = None, boot_later: bool = False) -> Desired:
    files = tuple((path, render_workflow(path)) for path in model.WORKFLOW_PATHS) + ((model.CONFIG_PATH, config.to_text()),)
    enforced = without_boot(config) if boot_later else config
    return Desired(config=config, files=files, settings=SETTINGS, actions=ACTIONS, ruleset=ruleset(enforced), labels=LABELS,
                   previews=previews, boot_later=boot_later)


def without_boot(config: model.RepoConfig) -> model.RepoConfig:
    return dataclasses.replace(config, checks=tuple(c for c in config.checks if c != policy.PREVIEW_CHECK))


def carries(want: Desired) -> bool:
    return bool(want.previews and want.previews.entries)


def boot_waits(found: Found, config: model.RepoConfig, previews: Optional[Previews]) -> bool:
    """Whether `preview/boot` must stay out of the ruleset for now: the config names it, but the preview workflow is not on
    the default branch yet, and the pull request carrying it must merge first. A direct commit carries it before the
    ruleset changes, and a ruleset that already requires it keeps it."""
    if policy.PREVIEW_CHECK not in config.checks or preview_workflow_present(found) or not (previews and previews.entries):
        return False
    if boot_required(found):
        return False
    return found.setup_pr is not None or not found.direct_push


def boot_required(found: Found) -> bool:
    """An active ruleset requires `preview/boot`."""
    view = _ruleset_view(found.ruleset)
    return view.get("enforcement") == "active" and policy.PREVIEW_CHECK in {context for context, _ in view.get("checks") or ()}


def differing(have: Callable[[str], Optional[str]], want: Desired) -> list[str]:
    """The managed paths whose text `have` gives differs from what setup writes; the config compares by value."""
    return [path for path, text in want.files
            if not (_same_config(have(path), want.config)
                    if path == model.CONFIG_PATH and want.held is None else have(path) == text)]


def staged(found: Found, want: Desired) -> Desired:
    """`want`, with the config and the ruleset's checks held at the default branch's while a setup pull request updates
    the land workflows. The default branch's land-policy workflow judges that pull request with the policy pasted in it,
    which refuses a config key it predates, so both follow in the next setup run, once the new workflows are on the
    default branch."""
    if found.direct_push or model.WORKFLOW_PATH not in dict(found.workflows) or found.config_text is None:
        return want
    try:
        current = model.RepoConfig.from_text(found.config_text)
    except model.ConfigError:
        return want
    what = differing(lambda path: found_text(found, path), want)
    if model.CONFIG_PATH not in what or not set(what) & set(model.WORKFLOW_PATHS):
        return want
    current_data, wanted_data = json.loads(found.config_text), json.loads(dict(want.files)[model.CONFIG_PATH])
    if all(current_data.get(key) == value for key, value in wanted_data.items()):
        # Only keys dropped (the legacy preview ones): every pasted policy accepts that, and no check is added.
        return want
    files = tuple((path, found.config_text if path == model.CONFIG_PATH else text) for path, text in want.files)
    return dataclasses.replace(want, files=files, held=current, ruleset=ruleset(current))


def found_text(found: Found, path: str) -> Optional[str]:
    return found.config_text if path == model.CONFIG_PATH else dict(found.workflows).get(path)


def _ruleset_view(rs: Optional[dict]) -> dict:
    """The fields of a ruleset that setup owns, normalized, so GitHub's own extra fields never read as a change."""
    if rs is None:
        return {}
    rules = {rule["type"]: rule.get("parameters") or {} for rule in rs.get("rules", [])}
    pr, rsc = rules.get("pull_request"), rules.get("required_status_checks")
    ref = (rs.get("conditions") or {}).get("ref_name") or {}
    return {
        "enforcement": rs.get("enforcement"),
        "branches": (tuple(sorted(ref.get("include") or [])), tuple(sorted(ref.get("exclude") or []))),
        "bypass": tuple(sorted((a.get("actor_type"), a.get("actor_id"), a.get("bypass_mode")) for a in rs.get("bypass_actors") or [])),
        "deletion": "deletion" in rules,
        "non_fast_forward": "non_fast_forward" in rules,
        "pull_request": None if pr is None else tuple(
            (key, sorted(pr.get(key) or []) if key == "allowed_merge_methods" else pr.get(key)) for key in PULL_REQUEST_RULE),
        "checks": None if rsc is None else tuple(sorted((c.get("context"), c.get("integration_id")) for c in rsc.get("required_status_checks") or [])),
        "strict": None if rsc is None else bool(rsc.get("strict_required_status_checks_policy")),
        "enforce_on_create": None if rsc is None else not rsc.get("do_not_enforce_on_create"),
    }


def _describe_checks(checks) -> str:
    if checks is None:
        return "none"
    return ", ".join(f"{context}{' (GitHub Actions)' if source == ACTIONS_APP_ID else ''}" for context, source in checks) or "none"


def _describe_bypass(bypass) -> str:
    return ", ".join(f"{kind} {actor} ({mode})" for kind, actor, mode in bypass) or "nobody"


def ruleset_differences(found: Optional[dict], want: dict) -> tuple[str, ...]:
    """One line per owned field that differs, in the user's terms."""
    have, need = _ruleset_view(found), _ruleset_view(want)
    names = {
        "enforcement": lambda v: str(v),
        "branches": lambda v: "default branch" if v == (("~DEFAULT_BRANCH",), ()) else f"include {', '.join(v[0]) or 'none'}, exclude {', '.join(v[1]) or 'none'}",
        "bypass": _describe_bypass,
        "deletion": lambda v: "blocked" if v else "allowed",
        "non_fast_forward": lambda v: "blocked" if v else "allowed",
        "pull_request": lambda v: "none" if v is None else ", ".join(f"{k} {json.dumps(val)}" for k, val in v),
        "checks": _describe_checks,
        "strict": lambda v: "on" if v else "off",
        "enforce_on_create": lambda v: "on" if v else "off",
    }
    labels = {"enforcement": "enforcement", "branches": "branches", "bypass": "bypass", "deletion": "branch deletion",
              "non_fast_forward": "force push", "pull_request": "pull request rule", "checks": "required checks",
              "strict": "must be up to date", "enforce_on_create": "checks on branch creation"}
    return tuple(f"{labels[key]}: {names[key](have.get(key))} -> {names[key](need[key])}"
                 for key in need if have.get(key) != need[key])


def ruleset_body(want: dict, found: Optional[dict]) -> dict:
    """The body to send: the desired ruleset, keeping any rule and parameter of the existing one that setup does not own,
    so an update never removes a rule the owner added by hand."""
    if not found:
        return want
    old = {rule["type"]: rule for rule in found.get("rules", [])}
    rules = []
    for rule in want["rules"]:
        kept = old.get(rule["type"])
        if kept and "parameters" in rule:
            rule = {"type": rule["type"], "parameters": {**(kept.get("parameters") or {}), **rule["parameters"]}}
        rules.append(rule)
    owned = {rule["type"] for rule in want["rules"]}
    rules += [rule for rule in found.get("rules", []) if rule["type"] not in owned]
    return {**want, "rules": rules}


# --- reading the repository -----------------------------------------------------------------------------------------------


def _same_config(text: Optional[str], config: model.RepoConfig) -> bool:
    if text is None:
        return False
    try:
        parsed = model.RepoConfig.from_text(text)
        return not parsed.legacy_preview and parsed == config
    except model.ConfigError:
        return False


def read(gh: Gh, repo: model.Repo, app: Callable[[model.Repo], AppStatus]) -> Found:
    """The repository's current state through `gh api` as the user."""
    info = gh.ok("GET", f"repos/{repo.slug}")
    default = info["default_branch"]
    head = gh.ok("GET", f"repos/{repo.slug}/git/ref/heads/{urllib.parse.quote(default)}")["object"]["sha"]
    tree = gh.ok("GET", f"repos/{repo.slug}/git/trees/{head}?recursive=1")
    paths = tuple(item["path"] for item in tree.get("tree", []) if item.get("type") == "blob")
    blobs = tuple((item["path"], item["mode"], item["sha"]) for item in tree.get("tree", []) if item.get("type") in ("blob", "commit"))
    workflow_paths = [p for p in paths if p.startswith(".github/workflows/") and p.endswith((".yml", ".yaml")) and p.count("/") == 2]
    texts = tuple((p, gh.text(repo, p, head) or "") for p in workflow_paths)
    permissions = gh.ok("GET", f"repos/{repo.slug}/actions/permissions/workflow")
    status, _ = gh.call("GET", f"repos/{repo.slug}/rulesets?includes_parents=false&per_page=1")
    if status == 403 and info.get("private"):
        raise SetupError(f"{repo.slug} is private, and GitHub gives rulesets, which the gate is, to a private repository of a "
                         "personal account only with GitHub Pro. Without them it stays by hand: next opens its pull requests as "
                         "you, and a person merges them. Upgrade to Pro, or make it public, to gate it.")
    listed = [rs for rs in gh.pages(f"repos/{repo.slug}/rulesets?includes_parents=false")
              if rs.get("name") == RULESET_NAME and rs.get("target") == "branch"]
    found_ruleset = gh.ok("GET", f"repos/{repo.slug}/rulesets/{listed[0]['id']}") if listed else None
    branch_rules = gh.pages(f"repos/{repo.slug}/rules/branches/{urllib.parse.quote(default)}")
    pulls = gh.ok("GET", f"repos/{repo.slug}/pulls?state=open&head={urllib.parse.quote(f'{repo.owner}:{SETUP_BRANCH}')}")
    setup_pr = None
    if pulls:
        pr = pulls[0]
        files = tuple((path, gh.text(repo, path, pr["head"]["sha"])) for path in (*model.WORKFLOW_PATHS, model.CONFIG_PATH))
        listing = gh.ok("GET", f"repos/{repo.slug}/git/trees/{pr['head']['sha']}?recursive=1").get("tree", [])
        parents = gh.ok("GET", f"repos/{repo.slug}/git/commits/{pr['head']['sha']}").get("parents") or []
        setup_pr = SetupPR(number=pr["number"], url=pr["html_url"], node_id=pr["node_id"], files=files, armed=bool(pr.get("auto_merge")),
                           tree=tuple((item["path"], item["mode"], item["sha"]) for item in listing if item.get("type") in ("blob", "commit")),
                           parent=parents[0]["sha"] if len(parents) == 1 else None)
    labels = tuple((label["name"], label.get("color", "").lower(), label.get("description") or "")
                   for label in gh.pages(f"repos/{repo.slug}/labels"))
    event_policy = None
    if not info.get("private"):
        listed = gh.ok("GET", f"repos/{repo.slug}/actions/policies?per_page=100", version=POLICY_API).get("policies", [])
        mine = next((p for p in listed if p.get("name") == RULESET_NAME and p.get("source_type") == "Repository"), None)
        event_policy = gh.ok("GET", f"repos/{repo.slug}/actions/policies/{mine['id']}", version=POLICY_API) if mine else None
    status, listed_secrets = gh.call("GET", f"repos/{repo.slug}/actions/secrets?per_page=100")
    secrets = (frozenset(item["name"] for item in listed_secrets.get("secrets", []))
               if status == 200 and isinstance(listed_secrets, dict) else None)
    return Found(
        repo=repo, default_branch=default, head=head, private=bool(info.get("private")), owner=info["owner"]["login"], paths=paths,
        config_text=gh.text(repo, model.CONFIG_PATH, head), workflows=texts,
        settings=tuple((key, info.get(key)) for key, _ in SETTINGS),
        actions=tuple((key, permissions.get(key)) for key, _ in ACTIONS),
        ruleset=found_ruleset, direct_push=not any(rule.get("type") in PUSH_BLOCKERS for rule in branch_rules),
        setup_pr=setup_pr, labels=labels, app=app(repo), event_policy=event_policy, secrets=secrets, tree=blobs)


# --- deciding ---------------------------------------------------------------------------------------------------------------


@dataclasses.dataclass(frozen=True)
class Proposal:
    """What setup suggests when the repository has no config yet, for the user to confirm with flags."""

    design: tuple[str, ...]
    content: tuple[str, ...]
    checks: tuple[str, ...]
    reviewers: tuple[str, ...]

    def config(self) -> model.RepoConfig:
        return model.RepoConfig(mode=model.RepoMode.GATED, design=self.design, content=self.content, checks=self.checks,
                                reviewers=self.reviewers)


def _parsed(found: Found) -> tuple[list[workflows.Workflow], list[str]]:
    parsed, broken = [], []
    for path, text in found.workflows:
        if path in model.WORKFLOW_PATHS:
            continue
        try:
            parsed.append(workflows.parse(path, text))
        except workflows.YamlError as e:
            broken.append(f"{path}: {e}")
    return parsed, broken


def propose(found: Found) -> Proposal:
    """Globs from the repository's layout and the checks every pull request already runs."""
    design, content = [], []
    for path in found.paths:
        parts = path.split("/")
        if any(part in SKIP_DIRS for part in parts[:-1]):
            continue
        for i, part in enumerate(parts[:-1]):
            if part in DESIGN_DIRS or part in CONTENT_DIRS:
                glob = "/".join(parts[:i + 1]) + "/**"
                target = design if part in DESIGN_DIRS else content
                if glob not in target and not any(policy.matches(glob[:-3], g) for g in target):
                    target.append(glob)
                break
        else:
            if path.endswith(DESIGN_EXTENSIONS) and not any(policy.matches(path, g) for g in design):
                design.append(f"**/*{pathlib.PurePosixPath(path).suffix}")
            if path.endswith(".mdx") and not any(policy.matches(path, g) for g in content):
                content.append("**/*.mdx")
    checks = []
    parsed, _ = _parsed(found)
    for wf in parsed:
        if wf.path != policy.PREVIEW_WORKFLOW_PATH and workflows.skips_prs(wf, found.default_branch) is None:
            for job in wf.jobs:
                name = workflows.check_name(job)
                if name and not job.matrix and name not in (model.CHECK_NAME, policy.REFRESH_NAME) and name not in checks:
                    checks.append(name)
    return Proposal(design=tuple(design), content=tuple(content), checks=tuple(checks), reviewers=(found.owner,))


def preview_workflow_present(found: Found) -> bool:
    return policy.PREVIEW_WORKFLOW_PATH in dict(found.workflows)


def with_boot_check(config: model.RepoConfig) -> model.RepoConfig:
    """`config` requiring `preview/boot`, once: the check's presence is the only record that previews are on."""
    if policy.PREVIEW_CHECK in config.checks:
        return config
    return dataclasses.replace(config, checks=(*config.checks, policy.PREVIEW_CHECK))


def _writes(want: Desired, wf: workflows.Workflow, job: workflows.Job, scope: str) -> bool:
    """Whether the job's token can write `scope` once setup has set the repository's default token permissions."""
    perms = workflows.effective_permissions(wf, job)
    if perms is None:
        return dict(want.actions).get("default_workflow_permissions") == "write"
    return workflows.grants_write(perms, scope)


def _runs_unmerged_code(wf: workflows.Workflow, default_branch: str) -> bool:
    """Whether a run of `wf` can check out code the default branch does not hold: true for every trigger but a schedule
    and a push limited to the default branch."""
    def merged_only(event: str, filters: dict) -> bool:
        if event == "schedule":
            return True
        return (event == "push" and set(filters) - {"paths", "paths-ignore"} == {"branches"}
                and list(map(str, filters.get("branches") or ())) == [default_branch])
    return not all(merged_only(event, filters) for event, filters in wf.triggers.items())


def _audit_preview(found: Found, want: Desired, parsed: list[workflows.Workflow]) -> Audit:
    """`preview/boot` comes only from the land-preview workflow on the default branch, which runs on every new head, and
    no other workflow a pull request can start may write a Deployment, the evidence land/policy reads."""
    refusals, notes = [], []
    producer = next((wf for wf in parsed if wf.path == policy.PREVIEW_WORKFLOW_PATH), None)
    if producer is None:
        refusals.append(f"`{policy.PREVIEW_CHECK}` is required, but {policy.PREVIEW_WORKFLOW_PATH} is not on {found.default_branch}: "
                        "run `skit land preview enable` first, or leave the check out")
    else:
        types = producer.triggers.get(policy.VERDICT_EVENT)
        listed = set(map(str, (types or {}).get("types") or ())) if isinstance(types, dict) else set()
        if types is None or not set(policy.PREVIEW_ACTIONS) | {"closed"} <= listed:
            refusals.append(f"{producer.path} must run on pull_request_target opened, synchronize, reopened, and closed")
        if not any(workflows.check_name(job) == policy.PREVIEW_CHECK for job in producer.jobs):
            refusals.append(f"{producer.path} has no job named `{policy.PREVIEW_CHECK}`; run make-preview vendor again")
    for wf in parsed:
        if wf is producer:
            continue
        if any(workflows.produces(job, policy.PREVIEW_CHECK) for job in wf.jobs):
            refusals.append(f"{wf.path} also reports `{policy.PREVIEW_CHECK}`; only {policy.PREVIEW_WORKFLOW_PATH} may")
        if _runs_unmerged_code(wf, found.default_branch):
            jobs = [job.id for job in wf.jobs if _writes(want, wf, job, "deployments")]
            if jobs:
                refusals.append(f"{wf.path} can run code that is not on {found.default_branch} and {_jobs(jobs, 'can', 'can')} write "
                                f"deployments, so it could forge the preview land/policy reads; drop that permission or the trigger")
    if producer is not None and policy.PREVIEW_CHECK not in want.config.checks:
        notes.append(f"{producer.path} is on {found.default_branch}, but `{policy.PREVIEW_CHECK}` is not required: "
                     "`skit land setup` requires it")
    return Audit(tuple(refusals), tuple(notes))


def _jobs(ids: list[str], one: str = "declares", many: str = "declare") -> str:
    named = ", ".join(f"`{i}`" for i in ids)
    return f"job {named} {one}" if len(ids) == 1 else f"jobs {named} {many}"


def with_carried_workflows(found: Found, want: Desired) -> Found:
    """`found` with its workflows as the default branch will hold them once the carried previews land, so the audit
    reads what will run, not what runs now."""
    if not carries(want):
        return found
    texts = dict(found.workflows)
    for e in want.previews.entries:
        if not (e.path.startswith(".github/workflows/") and e.path.endswith((".yml", ".yaml")) and e.path.count("/") == 2):
            continue
        if e.sha is None:
            texts.pop(e.path, None)
        else:
            texts[e.path] = want.previews.content(e.sha).decode(errors="replace")
    return dataclasses.replace(found, workflows=tuple(texts.items()))


def audit(found: Found, want: Desired) -> Audit:
    """`_audit` of what the default branch will hold once the carried previews land, and of what it holds now: a
    workflow the previews delete still runs from the default branch until their pull request merges, so the generic
    checks read both; the preview producer is judged as it will land."""
    after = _audit(with_carried_workflows(found, want), want)
    if not carries(want):
        return after
    now = _audit(found, want, previews=False)
    return Audit(tuple(dict.fromkeys(after.refusals + now.refusals)), after.notes)


def _audit(found: Found, want: Desired, previews: bool = True) -> Audit:
    """What stops setup, and what the user should know first.

    Refused: a workflow setup cannot read; a workflow on pull requests whose token can write checks or statuses, since it
    could report a green `land/policy`; a required check whose workflow skips some pull requests, since a skipped
    required check stays pending and blocks the pull request forever; `land/policy` listed as a check of its own.
    Noted: workflows whose token goes from write to read; workflows that may push to the default branch; a required
    check no workflow here reports."""
    parsed, broken = _parsed(found)
    refusals = [f"cannot read {problem}; setup checks every workflow before it trusts land/policy" for problem in broken]
    notes = []
    if want.held is not None:
        notes.append(f"{model.CONFIG_PATH} changes once the pull request with the new land workflows merges, which setup "
                     f"waits for: until then land/policy judges pull requests with the policy {found.default_branch} "
                     f"holds, which refuses a config key it predates")
    for wf in parsed:
        if any(event in wf.triggers for event in workflows.PR_EVENTS):
            for job in wf.jobs:
                perms = workflows.effective_permissions(wf, job)
                scopes = [s for s in ("checks", "statuses") if workflows.grants_write(perms, s)]
                if scopes:
                    refusals.append(f"{wf.path} runs on pull requests and job `{job.id}` can write {' and '.join(scopes)}, so it "
                                    f"could report a green {model.CHECK_NAME}; drop that permission or the pull request trigger")
    for check in want.config.checks:
        if check in (model.CHECK_NAME, policy.REFRESH_NAME):
            refusals.append(f"{check} is land's own check; do not list it under checks")
            continue
        sources = [wf for wf in parsed if any(workflows.produces(job, check) for job in wf.jobs)]
        if not sources:
            notes.append(f"no workflow here reports `{check}`; if another service does, it must report on every pull request, "
                         "or each one waits forever")
        elif all(workflows.skips_prs(wf, found.default_branch) for wf in sources):
            why = "; ".join(f"{wf.path}: {workflows.skips_prs(wf, found.default_branch)}" for wf in sources)
            refusals.append(f"`{check}` may be skipped ({why}); a skipped required check stays pending and blocks the pull "
                            f"request, so remove the filter or leave `{check}` out")
    if dict(found.actions).get("default_workflow_permissions") == "write":
        for wf in parsed:
            jobs = [job.id for job in wf.jobs if workflows.effective_permissions(wf, job) is None]
            if jobs:
                notes.append(f"{wf.path}: {_jobs(jobs)} no permissions, so the token goes from write to read; "
                             "add a `permissions:` block to any job that writes")
    for wf in parsed:
        pushers = [job.id for job in wf.jobs if workflows.grants_write(workflows.effective_permissions(wf, job), "contents")]
        if pushers:
            notes.append(f"{wf.path}: {_jobs(pushers, 'can', 'can')} write contents; a push from it to "
                         f"{found.default_branch} will be refused, because the ruleset has no bypass")
    if ruleset_waits(found, want):
        notes.append(f"the {RULESET_NAME} ruleset waits for the setup pull request: it requires {model.CHECK_NAME}, which nothing "
                     f"reports until the workflow is on {found.default_branch}; setup waits for that pull request to merge")
    if want.config.legacy_preview:
        notes.append(model.LEGACY_PREVIEW_NOTE)
    if previews and (policy.PREVIEW_CHECK in want.config.checks or preview_workflow_present(found)):
        preview_audit = _audit_preview(found, want, parsed)
        refusals.extend(preview_audit.refusals)
        notes.extend(preview_audit.notes)
    return Audit(tuple(refusals), tuple(notes))


def ruleset_waits(found: Found, want: Desired) -> bool:
    """Whether the ruleset must wait for a setup pull request: the default branch has no land-policy workflow yet, and the
    workflow can only arrive by pull request. Requiring land/policy before then would leave every pull request, the setup
    one included, waiting for a check nothing reports."""
    view = _ruleset_view(found.ruleset)
    required = view.get("enforcement") == "active" and model.CHECK_NAME in {context for context, _ in view.get("checks") or ()}
    return model.WORKFLOW_PATH not in dict(found.workflows) and not found.direct_push and not required


def pinned(want: dict, found: Optional[dict]) -> dict:
    """The desired ruleset with each required check keeping the source the existing ruleset pins it to, so setup never
    lets another app report a check the owner bound to one."""
    pins = {}
    for rule in (found or {}).get("rules", []):
        if rule["type"] == "required_status_checks":
            pins = {c["context"]: c["integration_id"] for c in (rule.get("parameters") or {}).get("required_status_checks", [])
                    if c.get("integration_id") is not None}
    rules = []
    for rule in copy.deepcopy(want["rules"]):
        if rule["type"] == "required_status_checks":
            for check in rule["parameters"]["required_status_checks"]:
                if "integration_id" not in check and check["context"] in pins:
                    check["integration_id"] = pins[check["context"]]
        rules.append(rule)
    return {**want, "rules": rules}


def _listing(items: list[str]) -> str:
    return items[0] if len(items) == 1 else f"{', '.join(items[:-1])} and {items[-1]}"


def _event_view(p: Optional[dict]) -> Optional[tuple]:
    if not p:
        return None
    paths = ((p.get("conditions") or {}).get("workflow_path") or {})
    rules = tuple(sorted((r.get("type"), tuple(sorted((r.get("parameters") or {}).get("allowed_events") or ()))) for r in p.get("rules") or ()))
    return p.get("enforcement"), tuple(sorted(paths.get("include") or ())), tuple(sorted(paths.get("exclude") or ())), rules


def _events_policy_for(found: Found, want: Optional[Desired] = None) -> dict:
    if found.private or not (preview_workflow_present(found) or (want is not None and carries(want))):
        return EVENT_POLICY
    return _preview_events_policy()


def _preview_events_policy() -> dict:
    """EVENT_POLICY with the preview workflow added: it runs on pull_request_target, its daily schedule, and the
    sweep's workflow_dispatch, and land-refresh on its workflow_run."""
    allowed = [*EVENT_POLICY["rules"][0]["parameters"]["allowed_events"], "schedule", "workflow_dispatch", "workflow_run"]
    return {**EVENT_POLICY,
            "conditions": {"workflow_path": {"include": [*model.WORKFLOW_PATHS, policy.PREVIEW_WORKFLOW_PATH], "exclude": []}},
            "rules": [{"type": "restrict_action_events", "parameters": {"allowed_events": sorted(allowed)}}]}


def events_change(found: Found, want: Optional[Desired] = None) -> Optional[Change]:
    """The `land` Actions policy a public repository needs, or None. A private one runs `pull_request_target` as before."""
    policy_body = _events_policy_for(found, want)
    if found.private or _event_view(found.event_policy) == _event_view(policy_body):
        return None
    verb = "update" if found.event_policy else "create"
    paths = policy_body["conditions"]["workflow_path"]["include"]
    events = policy_body["rules"][0]["parameters"]["allowed_events"]
    return Change("events", f"{verb} Actions policy {RULESET_NAME}: {' and '.join(paths)} may run on {', '.join(events)}")


def diff(found: Found, want: Desired) -> tuple[Change, ...]:
    """The changes that turn `found` into `want`, in apply order. () means the repository is set up. Pure."""
    changes = []
    have = dict(found.settings)
    changes += [Change("settings", f"{key}: {json.dumps(have.get(key))} -> {json.dumps(value)}") for key, value in want.settings if have.get(key) != value]
    have = dict(found.actions)
    changes += [Change("actions", f"{key}: {json.dumps(have.get(key))} -> {json.dumps(value)}") for key, value in want.actions if have.get(key) != value]
    changes += [c for c in (events_change(found, want),) if c]
    labels = {name: (color, description) for name, color, description in found.labels}
    for name, color, description in want.labels:
        if name not in labels:
            changes.append(Change("label", f"create label {name}"))
        elif labels[name] != (color, description):
            changes.append(Change("label", f"update label {name}"))
    what = differing(lambda path: found_text(found, path), want)
    if carries(want):
        count = len(want.previews.entries)
        what.append(f"the previews from {want.previews.branch} ({count} file{'' if count == 1 else 's'})")
    if what:
        pr = found.setup_pr
        if pr and pr_current(found, want, pr):
            if not pr.armed:
                changes.append(Change("setup-pr", f"arm auto-merge on {pr.url}"))
        elif pr:
            changes.append(Change("setup-pr", f"update {pr.url} with {_listing(what)}"))
        elif found.direct_push:
            changes.append(Change("files", f"commit {_listing(what)} to {found.default_branch}"))
        else:
            changes.append(Change("setup-pr", f"open a pull request from {SETUP_BRANCH} with {_listing(what)}, auto-merge armed"))
    if ruleset_waits(found, want):
        pass
    elif found.ruleset is None:
        changes.append(Change("ruleset", f"create ruleset {RULESET_NAME} on {found.default_branch}: required checks "
                                         f"{_describe_checks(_ruleset_view(want.ruleset)['checks'])}, up to date, squash only, "
                                         "resolved conversations, no deletion or force push, no bypass"))
    elif differences := ruleset_differences(found.ruleset, pinned(want.ruleset, found.ruleset)):
        changes.append(Change("ruleset", f"update ruleset {RULESET_NAME}: {'; '.join(differences)}"))
    for name in secrets_to_store(found, want.previews):
        source = (f"a new token of the Fly organization {want.previews.org} from your flyctl login, or PREVIEW_FLY_TOKEN"
                  if name == "PREVIEW_FLY_TOKEN" else "the test values you entered" if name in want.previews.store else name)
        changes.append(Change("secrets", f"store {name}: {source}"))
    return tuple(changes)


# --- applying ---------------------------------------------------------------------------------------------------------------


def blob_sha(text: str) -> str:
    data = text.encode()
    return hashlib.sha1(b"blob %d\0" % len(data) + data).hexdigest()


def expected_tree(found: Found, want: Desired) -> dict[str, tuple[str, str]]:
    """Every blob setup's commit on the default branch's head holds, by path: that head's, with the carried previews and
    the managed files written over it."""
    tree = {path: (mode, sha) for path, mode, sha in found.tree}
    for e in (want.previews.entries if carries(want) else ()):
        if e.sha is None:
            tree.pop(e.path, None)
        else:
            tree[e.path] = (e.mode, e.sha)
    tree.update({path: ("100644", blob_sha(text)) for path, text in want.files})
    return tree


def pr_current(found: Found, want: Desired, pr: SetupPR) -> bool:
    """Whether the setup pull request's head is exactly setup's commit: one commit on the default branch's head, with
    nothing more, nothing less, and no other mode. A head built on an older default branch is rebuilt, since its squash
    would merge three ways and could keep what the default branch changed since."""
    return pr.parent == found.head and {path: (mode, sha) for path, mode, sha in pr.tree} == expected_tree(found, want)


def _carried_entries(gh: Gh, slug: str, want: Desired) -> list[dict]:
    """The previews' tree entries, each blob uploaded from the owner's checkout. The managed files win a shared path."""
    managed = {path for path, _ in want.files}
    entries = []
    for e in (want.previews.entries if carries(want) else ()):
        if e.path in managed:
            continue
        if e.sha is not None:
            content = base64.b64encode(want.previews.content(e.sha)).decode()
            uploaded = gh.ok("POST", f"repos/{slug}/git/blobs", {"content": content, "encoding": "base64"})["sha"]
            if uploaded != e.sha:
                raise SetupError(f"GitHub stored {e.path} as {uploaded[:12]}, not {e.sha[:12]}")
        entries.append({"path": e.path, "mode": e.mode, "type": "blob", "sha": e.sha})
    return entries


def _commit_files(gh: Gh, found: Found, want: Desired, parent: str, message: str) -> str:
    slug = found.repo.slug
    base_tree = gh.ok("GET", f"repos/{slug}/git/commits/{parent}")["tree"]["sha"]
    tree = gh.ok("POST", f"repos/{slug}/git/trees", {"base_tree": base_tree, "tree": [
        *_carried_entries(gh, slug, want),
        *({"path": path, "mode": "100644", "type": "blob", "content": text} for path, text in want.files)]})
    return gh.ok("POST", f"repos/{slug}/git/commits", {"message": message, "tree": tree["sha"], "parents": [parent]})["sha"]


SETUP_PR_BODY = """## Scope

Installs or updates land's merge gate: `.github/workflows/land-policy.yml` (the `land/policy` check),
`.github/workflows/land-refresh.yml` (which reruns that check on a review, a label, or an edited description), both with
the land skill's `policy.py` inside, and `.github/land.json` (review paths, required checks, reviewers).

## Why a pull request

The default branch is already behind the `land` ruleset, so setup changes the gate through it instead of turning it
off. `land/policy` counts a pull request the owner opened and pushed as reviewed by the owner, so this one merges on
its own once its checks pass.
"""

PREVIEWS_PR_BODY = """## Why

The owner ran `skit land preview enable`, which installs `{branch}`, the branch `make-preview prove` passed on: the
`land-preview` workflow, `.preview/`, and the app's side of the preview. `land/policy` counts a pull request the owner
opened and pushed as reviewed by the owner, so this one merges on its own once its checks pass. Once it merges,
`preview/boot` becomes a required check; `.github/land.json` names it here, when it did not yet.
"""

ARM = "mutation($id: ID!) { enablePullRequestAutoMerge(input: {pullRequestId: $id, mergeMethod: SQUASH}) { clientMutationId } }"
MERGE = ("mutation($id: ID!, $head: GitObjectID!) { mergePullRequest(input: {pullRequestId: $id, mergeMethod: SQUASH, "
         "expectedHeadOid: $head}) { pullRequest { merged } } }")


def _setup_preview_body(body: str) -> str:
    """The setup pull request's description with a no-preview request, so land-preview, which refuses a code pull
    request without one, passes it without a deploy."""
    return preview_request.with_request(body, preview_request.PreviewRequest(preview_request.NoPreview(SETUP_NO_PREVIEW)))


def _arm(gh: Gh, node_id: str) -> Optional[str]:
    """Arm squash auto-merge; the reason GitHub refused, or None."""
    answer = gh.ok("POST", "graphql", {"query": ARM, "variables": {"id": node_id}})
    errors = answer.get("errors") if isinstance(answer, dict) else None
    return "; ".join(e.get("message", "") for e in errors) if errors else None


def _merge_now(gh: Gh, slug: str, pr: SetupPR) -> str:
    """GitHub will not arm auto-merge on a pull request it could merge right now, so ask it to merge the head it holds,
    once, which the ruleset decides exactly as auto-merge would have."""
    head = gh.ok("GET", f"repos/{slug}/pulls/{pr.number}")["head"]["sha"]
    answer = gh.ok("POST", "graphql", {"query": MERGE, "variables": {"id": pr.node_id, "head": head}})
    errors = answer.get("errors") if isinstance(answer, dict) else None
    if errors:
        raise SetupError(f"GitHub could merge {pr.url} right now, so it would not arm auto-merge, and refused to merge "
                         f"{head[:12]}: {'; '.join(e.get('message', '') for e in errors)}")
    return f"merged {pr.url} at {head[:12]}: GitHub could merge it right now, so it would not arm auto-merge"


def apply(gh: Gh, found: Found, want: Desired, changes: tuple[Change, ...], say: Callable[[str], None] = print) -> Optional[SetupPR]:
    """Make each change, in the module docstring's order, and stop at the first failure (SetupError). No step loosens
    the ruleset, so a failure at any point leaves the repository at least as gated as it was found. Returns the setup
    pull request it opened, updated, or armed."""
    touched = None
    slug = found.repo.slug
    kinds = {change.what for change in changes}
    if "settings" in kinds:
        have = dict(found.settings)
        gh.ok("PATCH", f"repos/{slug}", {key: value for key, value in want.settings if have.get(key) != value})
        say("set " + ", ".join(c.summary for c in changes if c.what == "settings"))
    if "actions" in kinds:
        gh.ok("PUT", f"repos/{slug}/actions/permissions/workflow", dict(want.actions))
        say("set " + ", ".join(c.summary for c in changes if c.what == "actions"))
    if "events" in kinds:
        policy_body = _events_policy_for(found, want)
        if found.event_policy:
            gh.ok("PUT", f"repos/{slug}/actions/policies/{found.event_policy['id']}", policy_body, version=POLICY_API)
        else:
            gh.ok("POST", f"repos/{slug}/actions/policies", policy_body, version=POLICY_API)
        say(next(c.summary for c in changes if c.what == "events").replace("create ", "created ", 1).replace("update ", "updated ", 1))
    labels = {name for name, _, _ in found.labels}
    for name, color, description in want.labels:
        if any(c.what == "label" and c.summary.endswith(f" {name}") for c in changes):
            if name in labels:
                gh.ok("PATCH", f"repos/{slug}/labels/{urllib.parse.quote(name, safe='')}", {"color": color, "description": description})
            else:
                gh.ok("POST", f"repos/{slug}/labels", {"name": name, "color": color, "description": description})
            say(f"{'updated' if name in labels else 'created'} label {name}")
    if "files" in kinds:
        commit = _commit_files(gh, found, want, found.head, "ci(land): install the land/policy gate")
        gh.ok("PATCH", f"repos/{slug}/git/refs/heads/{urllib.parse.quote(found.default_branch)}", {"sha": commit, "force": False})
        say(f"committed {', '.join(path for path, _ in want.files)} to {found.default_branch} as {commit[:12]}")
    if "setup-pr" in kinds:
        pr = found.setup_pr
        if not (pr and pr_current(found, want, pr)):
            if carries(want):
                subject = title = f"ci(preview): install the previews from {want.previews.branch}"
                body = PREVIEWS_PR_BODY.format(branch=want.previews.branch)
            else:
                subject, title, body = "ci(land): update the land/policy gate", "ci(land): update the land gate", SETUP_PR_BODY
            commit = _commit_files(gh, found, want, found.head, subject)
            body = _setup_preview_body(body) if preview_workflow_present(found) or carries(want) else body
            if pr and (preview_workflow_present(found) or carries(want)):
                gh.ok("PATCH", f"repos/{slug}/pulls/{pr.number}", {"body": body})
            status, _ = gh.call("GET", f"repos/{slug}/git/ref/heads/{SETUP_BRANCH}")
            if status == 200:
                gh.ok("PATCH", f"repos/{slug}/git/refs/heads/{SETUP_BRANCH}", {"sha": commit, "force": True})
            else:
                gh.ok("POST", f"repos/{slug}/git/refs", {"ref": f"refs/heads/{SETUP_BRANCH}", "sha": commit})
            if pr is None:
                opened = gh.ok("POST", f"repos/{slug}/pulls", {"title": title, "head": SETUP_BRANCH,
                                                               "base": found.default_branch, "body": body})
                pr = SetupPR(number=opened["number"], url=opened["html_url"], node_id=opened["node_id"], files=want.files, armed=False)
                say(f"opened {pr.url}")
            else:
                say(f"pushed {commit[:12]} to {pr.url}")
        refused = _arm(gh, pr.node_id)
        if refused and "clean status" in refused.lower():
            say(_merge_now(gh, slug, pr))
        elif refused:
            raise SetupError(f"GitHub would not arm auto-merge on {pr.url}: {refused}")
        else:
            say(f"auto-merge on {pr.url}: armed")
        touched = pr
    if "ruleset" in kinds:
        current = gh.ok("GET", f"repos/{slug}/rulesets/{found.ruleset['id']}") if found.ruleset else None
        body = ruleset_body(pinned(want.ruleset, current), current)
        if found.ruleset is None:
            status, data = gh.call("POST", f"repos/{slug}/rulesets", body)
        else:
            status, data = gh.call("PUT", f"repos/{slug}/rulesets/{found.ruleset['id']}", body)
        if not 200 <= status < 300:
            message = data.get("message") if isinstance(data, dict) else str(data)[:200]
            plan = (" Rulesets on a private repository of a personal account need GitHub Pro."
                    if found.private and status in (403, 404, 422) else "")
            raise SetupError(f"GitHub refused the ruleset: HTTP {status} {message}.{plan}")
        say(f"{'created' if found.ruleset is None else 'updated'} ruleset {RULESET_NAME} (id {data.get('id')})")
    if "secrets" in kinds:
        for name in secrets_to_store(found, want.previews):
            try:
                value = want.previews.value(name)
            except SecretError as e:
                raise SetupError(str(e)) from None
            gh.secret(found.repo, name, value)
            say(f"stored {name}")
    return touched


def follows(found: Found, want: Desired) -> tuple[str, ...]:
    """What setup can change only once its pull request merges."""
    after = []
    if want.held is not None:
        after.append(f"the config change in {model.CONFIG_PATH}")
    if ruleset_waits(found, want):
        after.append(f"the {RULESET_NAME} ruleset")
    if want.boot_later:
        after.append(f"{policy.PREVIEW_CHECK} as a required check")
    return tuple(after)


FAILED = ("failure", "timed_out", "action_required")


def wait_for_merge(gh: Gh, repo: model.Repo, number: int, say: Callable[[str], None] = print, sleep: Callable = time.sleep,
                   clock: Callable[[], float] = time.monotonic, limit_s: int = 1800, poll_s: int = 15) -> str:
    """Poll the setup pull request until it merges ("merged"), closes ("closed"), a check fails ("failed: <names>"), or
    `limit_s` passes ("timeout"). The latest run of each check decides, so a run cancelled by a newer push is no failure."""
    start = clock()
    while True:
        pr = gh.ok("GET", f"repos/{repo.slug}/pulls/{number}")
        if pr.get("merged"):
            return "merged"
        if pr.get("state") == "closed":
            return "closed"
        runs = gh.ok("GET", f"repos/{repo.slug}/commits/{pr['head']['sha']}/check-runs?per_page=100").get("check_runs", [])
        latest = {}
        for run in sorted(runs, key=lambda r: r["id"]):
            latest[run["name"]] = run
        failed = sorted(name for name, run in latest.items() if run.get("conclusion") in FAILED)
        if failed:
            return f"failed: {', '.join(failed)}"
        if clock() - start >= limit_s:
            return "timeout"
        sleep(poll_s)


# --- reporting --------------------------------------------------------------------------------------------------------------


def describe(config: model.RepoConfig) -> str:
    def items(values):
        return ", ".join(values) or "none"
    return (f"mode {config.mode.value}; design {items(config.design)}; content {items(config.content)}; checks {items(config.checks)}; "
            f"reviewers {items(config.reviewers)}")


def command(script: str, config: model.RepoConfig, repo: Optional[model.Repo] = None) -> str:
    """The exact `setup --apply` line that writes `config`, so the user confirms a proposal by running it."""
    parts = ["python3", script, "setup", "--apply"]
    if repo:
        parts += ["--repo", repo.slug]
    for flag, values in (("--design", config.design), ("--content", config.content), ("--check", config.checks), ("--reviewer", config.reviewers)):
        for value in values:
            parts += [flag, value]
    return " ".join(shlex.quote(part) for part in parts)


def report(found: Found, want: Desired, changes: tuple[Change, ...], checked: Audit, command: str = "land setup") -> str:
    lines = [f"{command} for {found.repo.slug} (default branch {found.default_branch})", "",
             f"Config ({model.CONFIG_PATH}): {describe(want.config)}"]
    if found.ruleset and found.ruleset.get("enforcement") != "active":
        lines.append(f"Warning: ruleset {RULESET_NAME} is {found.ruleset.get('enforcement')}, so nothing is gated until it is active again.")
    if found.setup_pr:
        lines.append(f"Setup pull request: {found.setup_pr.url}")
    lines.append("")
    if changes:
        lines.append("Changes, in apply order:")
        lines += [f"  - {change.what}: {change.summary}" for change in changes]
    else:
        lines.append("Already set up, nothing to change.")
    if checked.refusals:
        lines += ["", "Refused until fixed:"] + [f"  - {r}" for r in checked.refusals]
    after = follows(found, want)
    if after:
        lines += ["", f"The command waits for its pull request to merge, then changes {_listing(list(after))}."]
    if checked.notes:
        lines += ["", "Notes:"] + [f"  - {n}" for n in checked.notes]
    lines.append("")
    if found.app.installed:
        lines.append(f"App: installed, pushing as {found.app.detail}.")
    elif found.app.installed is False:
        lines.append(f"App: {found.app.detail} Nothing lands until it is installed.")
    else:
        lines.append(f"App: could not ask the gateway whether it is installed ({found.app.detail}).")
    return "\n".join(lines)
