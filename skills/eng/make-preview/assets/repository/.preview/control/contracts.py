"""Typed data accepted at the boundaries of trusted CI jobs: the owner's repository.json, a pull request's app.json, and
the JSON one job hands the next. Everything downstream trusts these types and validates nothing again."""
from __future__ import annotations

import json
import re
import urllib.parse
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path, PurePosixPath
from typing import Literal

import preview_request
from preview_request import PreviewRequest

Action = Literal["opened", "synchronize", "reopened", "closed"]
Stage = Literal["request", "build", "deploy", "boot", "browser", "publish"]
Skip = Literal["docs", "fork", "missing-secret", "not-requested", "obsolete"]
STAGES = ("request", "token", "build", "deploy", "boot", "browser", "publish")
SKIPS = ("docs", "fork", "missing-secret", "not-requested", "obsolete", "stacked")
TEST_SECRET_PREFIX = "PREVIEW_TEST_"
NAME = re.compile(r"[a-z][a-z0-9-]{1,29}")
ORG = re.compile(r"[a-z0-9][a-z0-9-]{0,62}")
REGION = re.compile(r"[a-z]{3}")
ENV_NAME = re.compile(r"[A-Z][A-Z0-9_]{0,63}")
RESERVED_ENV = re.compile(r"PREVIEW|PREVIEW_.*|FLY_.*|PORT")
ORIGIN = re.compile(r"https://[a-z0-9.-]+(?::[0-9]{1,5})?")
SHA = re.compile(r"[0-9a-f]{40}")
PNG_NAME = re.compile(r"(?:shot|smoke)-[0-9]{1,3}\.png")
PIN_VALUE = re.compile(r"[A-Za-z0-9._+-]{1,128}")
LIVE_KEY = re.compile(r"(?:^|[^A-Za-z0-9])live[_-]", re.I)
TARGET_KEYS = {"name", "dockerfile", "context", "port", "memory_mb", "pins", "boot", "health_path", "sign_in_path",
               "environment", "scenarios", "landing_scenario"}
MEMORY_STEP = 256
MAX_SUMMARY = 300


class Invalid(ValueError):
    """A declaration or a job input that does not parse; its message names what to change."""


class StageFailure(Exception):
    """A stage of the preview failed, for a reason the pull request may show: never a log line."""

    def __init__(self, stage: Stage, summary: str):
        super().__init__(f"{stage}: {summary}")
        self.stage, self.summary = stage, summary[:MAX_SUMMARY]


@dataclass(frozen=True)
class Limits:
    """What a PR's app.json is clamped to, so a PR cannot ask for more than the owner allowed."""
    targets: int
    memory_mb: int
    shots: int


@dataclass(frozen=True)
class Repository:
    """control/repository.json, read from the default branch. App names derive only from `name` and a PR number:
    `<name>-pr-<n>` for the first target, `<name>-pr-<n>-<target>` for the others, `<name>-images` for the one shared
    image repository. No string a PR wrote ever names what gets created or destroyed."""
    id: int
    slug: str
    default_sha: str
    name: str
    fly_org: str
    region: str
    limits: Limits
    runtime_test_keys: frozenset[str]
    browser_test_origins: frozenset[str]
    gateway: str = ""

    @property
    def images_app(self) -> str:
        return f"{self.name}-images"

    def app(self, number: int, target: str, first: bool) -> str:
        return f"{self.name}-pr-{number}" if first else f"{self.name}-pr-{number}-{target}"

    def owner_of(self, app: str) -> int | None:
        """The pull request an app of this repository's previews belongs to, or None for any other app."""
        found = re.fullmatch(rf"{re.escape(self.name)}-pr-([1-9][0-9]{{0,9}})(?:-[a-z][a-z0-9-]{{0,15}})?", app)
        return int(found.group(1)) if found else None


@dataclass(frozen=True)
class Run:
    id: int
    attempt: int
    url: str


@dataclass(frozen=True)
class Pull:
    number: int
    head: str
    head_repo_id: int
    action: Action


@dataclass(frozen=True)
class Plan:
    pull: Pull
    request: PreviewRequest
    browser_test_origins: frozenset[str]


@dataclass(frozen=True)
class Scenario:
    name: str
    path: str


@dataclass(frozen=True)
class Value:
    text: str


@dataclass(frozen=True)
class TestKey:
    name: str


@dataclass(frozen=True)
class Off:
    pass


EnvValue = Value | TestKey | Off


@dataclass(frozen=True)
class ReviewSurface:
    health_path: str
    scenarios: tuple[Scenario, ...]
    landing_scenario: str | None
    sign_in_path: str | None

    def landing_path(self) -> str:
        return next((s.path for s in self.scenarios if s.name == self.landing_scenario), "/")


@dataclass(frozen=True)
class Pin:
    """A build arg read from the production pin in the PR's own tree (D15), never a second copy in app.json."""
    arg: str
    file: PurePosixPath
    pattern: str  # a regular expression whose first group is the value; no match fails stage "build"


@dataclass(frozen=True)
class Boot:
    """The Machine's start, each stage a command of the image. It runs on every cold start, so a restarted Machine is
    seeded afresh like a new one; a resumed Machine keeps its memory. None on a target leaves the image's own command."""
    prepare: str | None
    seed: str | None
    serve: str


@dataclass(frozen=True)
class TargetSpec:
    """One deployable of the repository, such as tallyo's app and its website. Each gets its own Fly app per PR."""
    name: str
    dockerfile: PurePosixPath
    context: PurePosixPath
    port: int
    memory_mb: int
    pins: tuple[Pin, ...]
    boot: Boot | None
    surface: ReviewSurface
    environment: tuple[tuple[str, EnvValue], ...]


@dataclass(frozen=True)
class Declaration:
    """.preview/app.json from the PR's tree, validated as data. The first target is a shot's default and the
    Deployment's environment_url."""
    targets: tuple[TargetSpec, ...]


@dataclass(frozen=True)
class Live:
    """One target's released app for this head."""
    name: str
    origin: str
    revision: str
    surface: ReviewSurface

    def entry_url(self, path: str, session: preview_request.ReviewSession) -> str:
        """Where a visit to `path` starts: through the sign-in route for the reviewer when the target has one, which
        redirects to `next`, else the page itself."""
        if session == "reviewer" and self.surface.sign_in_path is not None:
            return f"{self.origin}{self.surface.sign_in_path}?next={urllib.parse.quote(path, safe='/')}"
        return self.origin + path


@dataclass(frozen=True)
class Released:
    """Every target healthy at the same revision. Posting the Deployment needs only this, so the link does not wait
    for the browser."""
    revision: str
    targets: tuple[Live, ...]
    waiting: tuple[str, ...] = ()  # test keys that ran switched off for want of their secret

    def target(self, name: str | None) -> Live:
        return self.targets[0] if name is None else next(t for t in self.targets if t.name == name)

    def landing_url(self, request: PreviewRequest) -> str:
        first = next(iter(preview_request.shots_of(request)), None)
        if first is not None:
            return self.target(first.target).entry_url(first.path, request.session)
        return self.targets[0].entry_url(self.targets[0].surface.landing_path(), request.session)


@dataclass(frozen=True)
class Skipped:
    reason: Skip
    note: str = ""  # the pull request's own words for a not-requested preview


@dataclass(frozen=True)
class Failure:
    stage: Stage
    summary: str


@dataclass(frozen=True)
class Screenshot:
    name: str
    path: str
    png: PurePosixPath


@dataclass(frozen=True)
class Evidence:
    revision: str
    landing_url: str
    named: tuple[Screenshot, ...]
    smoke: tuple[Screenshot, ...]
    failures: tuple[str, ...] = ()


@dataclass(frozen=True)
class Reviewed:
    released: Released
    evidence: Evidence


DeploymentResult = Released | Skipped | Failure
Publication = Reviewed | Skipped | Failure


def _object(data: object, keys: set[str], what: str) -> dict:
    if not isinstance(data, dict):
        raise Invalid(f"{what} must be an object")
    unknown = sorted(set(data) - keys)
    if unknown:
        raise Invalid(f"{what} has unknown keys: {', '.join(unknown)}")
    return data


def _int(value: object, low: int, high: int, what: str) -> int:
    if not isinstance(value, int) or isinstance(value, bool) or not low <= value <= high:
        raise Invalid(f"{what} must be a whole number from {low} to {high}")
    return value


def _str(value: object, pattern: re.Pattern, what: str) -> str:
    if not isinstance(value, str) or not pattern.fullmatch(value):
        raise Invalid(f"{what} must match {pattern.pattern}")
    return value


def page(value: object, what: str) -> str:
    try:
        if not isinstance(value, str):
            raise ValueError("a page path is a string")
        return preview_request.page_path(value)
    except ValueError as e:
        raise Invalid(f"{what}: {e}") from None


def read_repository(path: Path, repo_id: int, slug: str, workflow_sha: str) -> Repository:
    """The owner's repository.json from the default branch's checkout."""
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as e:
        raise Invalid(f"{path.name} does not parse: {e}") from None
    data = _object(data, {"version", "name", "preview_org", "region", "limits", "runtime_test_keys", "browser_test_origins",
                          "gateway"}, path.name)
    if data.get("version") != 1:
        raise Invalid(f"{path.name}: version must be 1")
    limits = _object(data.get("limits"), {"targets", "memory_mb", "shots"}, "limits")
    keys, origins = data.get("runtime_test_keys", []), data.get("browser_test_origins", [])
    if not isinstance(keys, list) or not isinstance(origins, list):
        raise Invalid("runtime_test_keys and browser_test_origins must be lists")
    name = _str(data.get("name"), NAME, "name")
    if "-pr-" in name:
        raise Invalid(f"{path.name}: name may not hold -pr-, or one repository's apps would look like another's pull requests")
    return Repository(
        id=repo_id, slug=slug, default_sha=workflow_sha, name=name,
        fly_org=_str(data.get("preview_org"), ORG, "preview_org"), region=_str(data.get("region"), REGION, "region"),
        limits=Limits(_int(limits.get("targets"), 1, 8, "limits.targets"),
                      _int(limits.get("memory_mb"), MEMORY_STEP, 16384, "limits.memory_mb"),
                      _int(limits.get("shots"), 1, preview_request.MAX_SHOTS, "limits.shots")),
        runtime_test_keys=frozenset(_str(k, ENV_NAME, "a runtime test key") for k in keys),
        browser_test_origins=frozenset(_str(o, ORIGIN, "a browser test origin") for o in origins),
        gateway=_str(data["gateway"], ORIGIN, "gateway") if data.get("gateway") else "")


def _inside(root: Path, value: object, what: str, kind: Literal["file", "dir"]) -> PurePosixPath:
    if not isinstance(value, str) or not value or value.startswith("/") or "\\" in value:
        raise Invalid(f"{what} must be a relative path inside the repository")
    rel = PurePosixPath(value)
    if any(part in ("..", "") for part in rel.parts):
        raise Invalid(f"{what} must not leave the repository")
    real = (root / rel).resolve()
    if not real.is_relative_to(root.resolve()):
        raise Invalid(f"{what} resolves outside the repository through a link")
    if (kind == "file" and not real.is_file()) or (kind == "dir" and not real.is_dir()):
        raise Invalid(f"{what} names no {'file' if kind == 'file' else 'folder'} in this commit: {value}")
    return rel


def _environment(data: object, repository: Repository, target: str, pending_keys: frozenset[str]) -> tuple[tuple[str, EnvValue], ...]:
    if not isinstance(data, dict):
        raise Invalid(f"target {target}: environment must be an object")
    out: list[tuple[str, EnvValue]] = []
    for name, spec in sorted(data.items()):
        _str(name, ENV_NAME, f"target {target}: an environment name")
        if RESERVED_ENV.fullmatch(name):
            raise Invalid(f"target {target}: {name} is set by the preview itself")
        if spec == {"off": True}:
            out.append((name, Off()))
        elif isinstance(spec, dict) and set(spec) == {"value"} and isinstance(spec["value"], str) and len(spec["value"]) <= 4096:
            out.append((name, Value(spec["value"])))
        elif isinstance(spec, dict) and set(spec) == {"test_key"} and isinstance(spec["test_key"], str):
            if spec["test_key"] not in repository.runtime_test_keys and spec["test_key"] in pending_keys:
                out.append((name, Off()))
                continue
            if spec["test_key"] not in repository.runtime_test_keys:
                raise Invalid(f"target {target}: {name} names test key {spec['test_key']}, which repository.json does not allow")
            out.append((name, TestKey(spec["test_key"])))
        else:
            raise Invalid(f'target {target}: {name} must be {{"value": "..."}}, {{"test_key": "NAME"}}, or {{"off": true}}')
    return tuple(out)


def _target(root: Path, data: object, repository: Repository, pending_keys: frozenset[str]) -> TargetSpec:
    data = _object(data, TARGET_KEYS, "a target")
    missing = sorted(TARGET_KEYS - set(data))
    if missing:
        raise Invalid(f"a target lacks {', '.join(missing)}")
    name = _str(data["name"], preview_request.TARGET, "a target's name")
    if not isinstance(data["pins"], list) or not isinstance(data["scenarios"], list):
        raise Invalid(f"target {name}: pins and scenarios must be lists")
    pins = []
    for pin in data["pins"]:
        pin = _object(pin, {"arg", "file", "pattern"}, f"target {name}: a pin")
        try:
            groups = re.compile(str(pin.get("pattern"))).groups
        except re.error as e:
            raise Invalid(f"target {name}: a pin's pattern does not compile: {e}") from None
        if groups < 1:
            raise Invalid(f"target {name}: a pin's pattern needs a group around the version")
        pins.append(Pin(_str(pin.get("arg"), ENV_NAME, f"target {name}: a pin's arg"),
                        _inside(root, pin.get("file"), f"target {name}: a pin's file", "file"), str(pin["pattern"])))
    boot = None
    if data["boot"] is not None:
        stages = _object(data["boot"], {"prepare", "seed", "serve"}, f"target {name}: boot")
        commands = [stages.get(k) for k in ("prepare", "seed", "serve")]
        if (not isinstance(stages.get("serve"), str)
                or not all(c is None or (isinstance(c, str) and 0 < len(c) <= 1024 and not re.search(r"[\x00-\x1f\x7f]", c))
                           for c in commands)):
            raise Invalid(f"target {name}: boot names prepare, seed, and serve as one-line commands of the image")
        boot = Boot(stages.get("prepare"), stages.get("seed"), stages["serve"])
    scenarios = []
    for item in data["scenarios"]:
        item = _object(item, {"name", "path"}, f"target {name}: a scenario")
        scenarios.append(Scenario(_str(item.get("name"), preview_request.TARGET, f"target {name}: a scenario's name"),
                                  page(item.get("path"), f"target {name}: scenario {item.get('name')}")))
    if len({s.name for s in scenarios}) != len(scenarios):
        raise Invalid(f"target {name}: scenario names must be unique")
    landing = data["landing_scenario"]
    if landing is not None and landing not in {s.name for s in scenarios}:
        raise Invalid(f"target {name}: landing_scenario names no scenario")
    memory = _int(data["memory_mb"], MEMORY_STEP, 65536, f"target {name}: memory_mb")
    if memory % MEMORY_STEP:
        raise Invalid(f"target {name}: memory_mb must be a multiple of {MEMORY_STEP}")
    context = PurePosixPath(".") if data["context"] == "." else _inside(root, data["context"], f"target {name}: context", "dir")
    return TargetSpec(
        name=name, dockerfile=_inside(root, data["dockerfile"], f"target {name}: dockerfile", "file"), context=context,
        port=_int(data["port"], 1, 65535, f"target {name}: port"), memory_mb=min(memory, repository.limits.memory_mb),
        pins=tuple(pins), boot=boot,
        surface=ReviewSurface(page(data["health_path"], f"target {name}: health_path"), tuple(scenarios), landing,
                              None if data["sign_in_path"] is None else page(data["sign_in_path"], f"target {name}: sign_in_path")),
        environment=_environment(data["environment"], repository, name, pending_keys))


def read_app(root: Path, repository: Repository, pending_keys: frozenset[str] = frozenset()) -> Declaration:
    """.preview/app.json of the exported tree at `root`, as data: bounded by the owner's limits, every path inside the
    tree, and no field that names a command for the runner or a Fly config of its own. A test key in `pending_keys` that
    repository.json does not allow yet runs switched off instead of refusing the app, as the default branch reads a
    pull request that adds one."""
    path = root / ".preview" / "app.json"
    if path.is_symlink() or not path.is_file():
        raise Invalid(".preview/app.json is missing from this commit")
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as e:
        raise Invalid(f".preview/app.json does not parse: {e}") from None
    data = _object(data, {"version", "targets"}, ".preview/app.json")
    if data.get("version") != 1:
        raise Invalid(".preview/app.json: version must be 1")
    targets = data.get("targets")
    if not isinstance(targets, list) or not 1 <= len(targets) <= repository.limits.targets:
        raise Invalid(f".preview/app.json declares 1 to {repository.limits.targets} targets")
    parsed = tuple(_target(root, t, repository, pending_keys) for t in targets)
    if len({t.name for t in parsed}) != len(parsed):
        raise Invalid(".preview/app.json: target names must be unique")
    return Declaration(parsed)


def declared_keys(root: Path) -> frozenset[str]:
    """The runtime test keys the exported tree's own repository.json declares, or none when it holds no readable list."""
    path = root / ".preview" / "control" / "repository.json"
    try:
        keys = json.loads(path.read_text(encoding="utf-8")).get("runtime_test_keys", []) if path.is_file() and not path.is_symlink() else []
    except (OSError, ValueError, AttributeError):
        return frozenset()
    return frozenset(k for k in keys if isinstance(k, str)) if isinstance(keys, list) else frozenset()


def test_secret(key: str) -> str:
    """The repository secret, or `.env.preview` line, that holds test key `key`."""
    return f"{TEST_SECRET_PREFIX}{key}"


def test_values(found: Mapping[str, object], repository: Repository) -> dict[str, str]:
    """Each test key repository.json allows whose `PREVIEW_TEST_<KEY>` in `found` (the repository's secrets, or
    `.env.preview`) holds a value: one line of text, not shaped like a live key. Any other entry is ignored, and a key
    with no value is left out, so its service runs switched off."""
    values = {}
    for key in sorted(repository.runtime_test_keys):
        value = found.get(test_secret(key))
        if value in (None, ""):
            continue
        if not isinstance(value, str) or len(value) > 4096 or re.search(r"[\x00-\x1f\x7f]", value):
            raise Invalid(f"{test_secret(key)} must be one line of text")
        if LIVE_KEY.search(value):
            raise Invalid(f"{test_secret(key)} looks like a live key; a preview takes a test-mode key or none")
        values[key] = value
    return values


def check_request(declaration: Declaration, request: PreviewRequest, limits: Limits) -> None:
    shots = preview_request.shots_of(request)
    if len(shots) > limits.shots:
        raise Invalid(f"the request names {len(shots)} shots; repository.json allows {limits.shots}")
    names = [t.name for t in declaration.targets]
    for shot in shots:
        if shot.target is not None and shot.target not in names:
            raise Invalid(f"a shot names target {shot.target}, which .preview/app.json does not declare ({', '.join(names)})")


# --- the JSON one job hands the next ---------------------------------------------------------------------------------


def _surface_data(s: ReviewSurface) -> dict:
    return {"health_path": s.health_path, "scenarios": [[x.name, x.path] for x in s.scenarios],
            "landing_scenario": s.landing_scenario, "sign_in_path": s.sign_in_path}


def _surface(d: dict) -> ReviewSurface:
    return ReviewSurface(page(d["health_path"], "health_path"),
                         tuple(Scenario(_str(n, preview_request.TARGET, "a scenario"), page(p, "a scenario")) for n, p in d["scenarios"]),
                         d["landing_scenario"], None if d["sign_in_path"] is None else page(d["sign_in_path"], "sign_in_path"))


def plan_json(plan: Plan) -> str:
    p = plan.pull
    return json.dumps({"pull": [p.number, p.head, p.head_repo_id, p.action], "request": preview_request.block(plan.request),
                       "origins": sorted(plan.browser_test_origins)}, sort_keys=True)


def plan_from_json(text: str) -> Plan:
    try:
        data = json.loads(text)
        number, head, repo_id, action = data["pull"]
        request = preview_request.from_body(data["request"])
        if request is None or not SHA.fullmatch(str(head)) or action not in ("opened", "synchronize", "reopened"):
            raise Invalid("the plan is malformed")
        return Plan(Pull(_int(number, 1, 10**9, "number"), head, _int(repo_id, 1, 10**12, "head repo id"), action), request,
                    frozenset(_str(o, ORIGIN, "an origin") for o in data["origins"]))
    except (ValueError, KeyError, TypeError) as e:
        raise Invalid(f"the plan is malformed: {e}") from None


def result_json(result: DeploymentResult) -> str:
    if isinstance(result, Released):
        data = {"kind": "released", "revision": result.revision, "waiting": list(result.waiting),
                "targets": [{"name": t.name, "origin": t.origin, "revision": t.revision, "surface": _surface_data(t.surface)}
                            for t in result.targets]}
    elif isinstance(result, Skipped):
        data = {"kind": "skipped", "reason": result.reason, "note": result.note}
    else:
        data = {"kind": "failure", "stage": result.stage, "summary": result.summary}
    return json.dumps(data, sort_keys=True)


def result_from_json(text: str) -> DeploymentResult:
    try:
        data = json.loads(text)
        if data["kind"] == "released":
            targets = tuple(Live(_str(t["name"], preview_request.TARGET, "a target"), _str(t["origin"], ORIGIN, "an origin"),
                                 str(t["revision"]), _surface(t["surface"])) for t in data["targets"])
            if not targets or any(t.revision != data["revision"] for t in targets):
                raise Invalid("the released targets disagree on the revision")
            waiting = tuple(_str(k, ENV_NAME, "a waiting test key") for k in data.get("waiting") or ())
            return Released(str(data["revision"]), targets, waiting)
        if data["kind"] == "skipped" and data["reason"] in SKIPS:
            return Skipped(data["reason"], str(data.get("note") or "")[:MAX_SUMMARY])
        if data["kind"] == "failure" and data["stage"] in STAGES:
            return Failure(data["stage"], str(data["summary"])[:MAX_SUMMARY])
    except (ValueError, KeyError, TypeError) as e:
        raise Invalid(f"the deploy result is malformed: {e}") from None
    raise Invalid("the deploy result is malformed")


def evidence_json(e: Evidence) -> str:
    def shots(items):
        return [[s.name, s.path, str(s.png)] for s in items]
    return json.dumps({"revision": e.revision, "landing_url": e.landing_url, "named": shots(e.named), "smoke": shots(e.smoke),
                       "failures": list(e.failures)}, sort_keys=True)


def evidence_from_json(text: str) -> Evidence:
    try:
        data = json.loads(text)

        def shots(items):
            return tuple(Screenshot(str(n)[:200], str(p)[:preview_request.MAX_PATH],
                                    PurePosixPath(_str(png, PNG_NAME, "a screenshot's file"))) for n, p, png in items)
        return Evidence(str(data["revision"]), str(data["landing_url"]), shots(data["named"]), shots(data["smoke"]),
                        tuple(str(f)[:MAX_SUMMARY] for f in data["failures"]))
    except (ValueError, KeyError, TypeError) as e:
        raise Invalid(f"the browser evidence is malformed: {e}") from None
