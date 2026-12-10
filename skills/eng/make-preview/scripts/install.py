#!/usr/bin/env python3
"""The owner's side of a repository's previews.

  status              what the repository lacks, in order; nothing once its previews are installed and current
  vendor              write the workflow, .preview/control/, and the AGENTS.md rule; scaffold .preview/ when absent
  prove               release the staged tree to throwaway apps with the workflow's own code, photograph it, destroy them

The owner installs a proved branch with `skit land preview enable`, which reads `proved_branch`, `owner_needs`, and
`secret_value` from here, and starts an agent running this skill when no proved branch waits.
"""
from __future__ import annotations

import argparse
import contextlib
import dataclasses
import fcntl
import importlib
import inspect
import json
import os
import re
import secrets
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Callable, Iterator

SKILL = Path(__file__).resolve().parent.parent
ASSETS = SKILL / "assets" / "repository"
CONTROL = ".preview/control"
WORKFLOW = ".github/workflows/land-preview.yml"
SCAFFOLDS = (".preview/app.json", ".preview/Dockerfile", ".preview/Caddyfile")
RULE_START = "<!-- make-preview:rule -->"
RULE_END = "<!-- /make-preview:rule -->"
RULE = """## Previews

A pull request that changes code gets a preview from `.preview/` (see `.preview/README.md`) when it asks for one. A
change that adds or changes a runtime variable, a service, a build or start command, or a page a feature needs updates
`.preview/app.json` and its Dockerfile in the same pull request; the required `preview/boot` check fails the next pull
request that deploys when one forgets. Hold a design or content change that matters for the owner's review with
`land next --shot <path> [<selector>]` for each page that shows it, which deploys a preview; give everything else
`--no-preview "<reason>"`, which deploys nothing and merges on green. Never edit `.preview/control/` or `.github/workflows/land-preview.yml`: `make-preview
vendor` writes them."""
PROOF = "make-preview-proof.json"
PROVE_NUMBER = 900_000_000
PLACEHOLDER = re.compile(r"<.*>")


class Refused(Exception):
    pass


def _land_scripts() -> Path:
    for skill in (Path(os.path.abspath(__file__)).parent.parent, SKILL):
        for candidate in (skill.parent / "land" / "scripts", skill.parent.parent / "shared" / "land" / "scripts"):
            if (candidate / "land_lib" / "policy.py").is_file():
                return candidate
    raise SystemExit("make-preview: the land skill is not installed beside it")


LAND_SCRIPTS = _land_scripts()
sys.path.insert(0, str(LAND_SCRIPTS))
from land_lib import policy  # noqa: E402


@dataclasses.dataclass(frozen=True)
class Install:
    root: Path
    assets: Path = ASSETS
    land_scripts: Path = LAND_SCRIPTS


@dataclasses.dataclass(frozen=True)
class Proof:
    staged_tree: str
    screenshots: tuple[Path, ...]
    failures: tuple[str, ...]


def git(root: Path, *args: str, check: bool = True) -> subprocess.CompletedProcess:
    done = subprocess.run(["git", "-C", str(root), *args], capture_output=True)
    if check and done.returncode:
        raise Refused(f"git {' '.join(args[:2])}: {done.stderr.decode(errors='replace').strip()[:300]}")
    return done


def text(root: Path, *args: str) -> str:
    return git(root, *args).stdout.decode().strip()


def default_branch(root: Path) -> str:
    found = git(root, "symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD", check=False).stdout.decode().strip()
    return found.split("/", 1)[1] if found.startswith("origin/") else "main"


def on_default(root: Path, path: str) -> str | None:
    done = git(root, "show", f"refs/remotes/origin/{default_branch(root)}:{path}", check=False)
    return done.stdout.decode() if done.returncode == 0 else None


def slug(root: Path) -> str:
    url = text(root, "config", "--get", "remote.origin.url")
    found = re.search(r"github\.com[:/]([^/\s]+)/([^/\s]+?)(?:\.git)?/?$", url)
    if not found:
        raise Refused("origin is not a GitHub repository")
    return f"{found.group(1)}/{found.group(2)}"


def common_dir(root: Path) -> Path:
    """The repository's git dir shared by every worktree, so a proof made in a worktree is found from the main checkout."""
    found = Path(text(root, "rev-parse", "--git-common-dir"))
    return found if found.is_absolute() else root / found


# --- what vendor writes ------------------------------------------------------------------------------------------------


def render_conventions() -> str:
    names = (("WORKFLOW", policy.PREVIEW_WORKFLOW), ("WORKFLOW_PATH", policy.PREVIEW_WORKFLOW_PATH),
             ("BOOT_CHECK", policy.PREVIEW_CHECK), ("ENVIRONMENT_PREFIX", policy.PREVIEW_ENVIRONMENT_PREFIX),
             ("TASK", policy.PREVIEW_TASK), ("SKIP_REASONS", policy.PREVIEW_SKIP_REASONS),
             ("OWNER_NO_PREVIEW", policy.OWNER_NO_PREVIEW))
    return "\n".join([
        '"""What this workflow shares with land/policy, generated from land\'s policy.py by `make-preview vendor`."""',
        "import re", "", *(f"{name} = {value!r}" for name, value in names),
        f"DOCS_ROOT_FILE = re.compile({policy.DOCS_ROOT_FILE.pattern!r})", "", "", inspect.getsource(policy.docs_only).rstrip(), ""])


def generated(assets: Path = ASSETS) -> dict[str, bytes]:
    """Every file vendor owns, by repository path, as it must read."""
    files = {WORKFLOW: (assets / WORKFLOW).read_bytes(), ".preview/README.md": (assets / ".preview" / "README.md").read_bytes()}
    for path in sorted((assets / CONTROL).iterdir()):
        if path.is_file() and path.suffix in (".py", ".txt"):
            files[f"{CONTROL}/{path.name}"] = path.read_bytes()
    files[f"{CONTROL}/preview_request.py"] = (LAND_SCRIPTS / "land_lib" / "preview_request.py").read_bytes()
    files[f"{CONTROL}/conventions.py"] = render_conventions().encode()
    return files


def stale(install: Install, staged: bool = False) -> tuple[str, ...]:
    """The generated files that differ from what vendor writes, in the working tree or, with `staged`, in the index."""
    def held(rel: str) -> bytes | None:
        if staged:
            done = git(install.root, "show", f":{rel}", check=False)
            return done.stdout if done.returncode == 0 else None
        path = install.root / rel
        return path.read_bytes() if path.is_file() else None
    return tuple(rel for rel, data in generated(install.assets).items() if held(rel) != data)


def with_rule(body: str) -> str:
    block = f"{RULE_START}\n{RULE}\n{RULE_END}"
    if RULE_START in body and RULE_END in body:
        return body[:body.index(RULE_START)] + block + body[body.index(RULE_END) + len(RULE_END):]
    return f"{body.rstrip()}\n\n{block}\n" if body.strip() else f"{block}\n"


def repository_config(existing: dict | None, args: argparse.Namespace, assets: Path = ASSETS) -> dict:
    updated = dict(existing or json.loads((assets / CONTROL / "repository.json").read_text()))
    for key, value in (("name", args.name), ("preview_org", args.org), ("region", args.region)):
        if value:
            updated[key] = value
    if args.key:
        updated["runtime_test_keys"] = sorted(set(args.key))
    if args.origin:
        updated["browser_test_origins"] = sorted(set(args.origin))
    return updated


def vendor(install: Install, args: argparse.Namespace) -> tuple[Path, ...]:
    """Write each generated file that differs, the owner's repository.json, the scaffolds the app's side starts from
    when absent, and the AGENTS.md rule; the paths it changed."""
    root, changed = install.root, []

    def write(rel: str, data: bytes) -> None:
        path = root / rel
        if path.is_file() and path.read_bytes() == data:
            return
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        changed.append(Path(rel))

    for rel, data in generated(install.assets).items():
        write(rel, data)
    config = root / CONTROL / "repository.json"
    existing = json.loads(config.read_text()) if config.is_file() else None
    write(f"{CONTROL}/repository.json", (json.dumps(repository_config(existing, args, install.assets), indent=2) + "\n").encode())
    if not (root / ".preview" / "app.json").exists():
        for rel in SCAFFOLDS:
            write(rel, (install.assets / rel).read_bytes())
    agents = root / "AGENTS.md"
    write("AGENTS.md", with_rule(agents.read_text() if agents.is_file() else "").encode())
    return tuple(changed)


# --- status -----------------------------------------------------------------------------------------------------------


def control(root: Path):
    """The repository's vendored control modules, imported from its checkout."""
    folder = str(root / CONTROL)
    sys.dont_write_bytecode = True
    if folder not in sys.path:
        sys.path.insert(0, folder)
    return importlib.import_module("contracts")


def repository(root: Path):
    contracts = control(root)
    path = root / CONTROL / "repository.json"
    if not path.is_file():
        raise Refused(f"{CONTROL}/repository.json is missing: run `make-preview vendor --name <prefix> --org <org> --region <region>`")
    data = json.loads(path.read_text())
    unset = [key for key in ("name", "preview_org", "region") if PLACEHOLDER.fullmatch(str(data.get(key, "")))]
    if unset:
        raise Refused(f"{CONTROL}/repository.json has no {', '.join(unset)} yet: run `make-preview vendor --name <prefix> "
                      "--org <org> --region <region>`")
    try:
        return contracts.read_repository(path, 1, slug(root), "")
    except contracts.Invalid as e:
        raise Refused(f"{CONTROL}/repository.json: {e}") from None


def secret_names(repo: str) -> set[str] | None:
    done = subprocess.run(["gh", "secret", "list", "--repo", repo, "--json", "name"], capture_output=True, text=True)
    if done.returncode:
        return None
    return {item["name"] for item in json.loads(done.stdout or "[]")}


def status(install: Install, list_secrets: Callable[[str], set[str] | None] = secret_names) -> tuple[str, ...]:
    """What the repository lacks, in order, or () when its previews are installed and current. The owner's
    `skit land preview enable` installs the proved previews and stores the Fly token after them."""
    root = install.root
    default = default_branch(root)
    git(root, "fetch", "--quiet", "origin", default, check=False)
    try:
        config = json.loads(on_default(root, policy.CONFIG_PATH) or "null")
    except ValueError:
        config = None
    config = config if isinstance(config, dict) else None
    outdated = stale(install)
    if outdated:
        return (f"not the current copy: {', '.join(outdated)}; run `make-preview vendor`",)
    lines = []
    try:
        repo = repository(root)
    except Refused as e:
        return (str(e),)
    contracts = control(root)
    try:
        contracts.read_app(root, repo)
    except contracts.Invalid as e:
        lines.append(f"{e}; write .preview/app.json and each target's Dockerfile per .preview/README.md")
    agents = root / "AGENTS.md"
    if not agents.is_file() or with_rule(agents.read_text()) != agents.read_text():
        lines.append("AGENTS.md lacks the previews rule: run `make-preview vendor`")
    if any((root / "docs" / name).is_file() for name in ("package.json", "index.html", "astro.config.mjs")):
        lines.append("docs/ holds a site, but land treats docs/** as documentation and deploys no preview for a change to it alone")
    installed = on_default(root, WORKFLOW) is not None
    storing = {"PREVIEW_FLY_TOKEN": "`skit land preview enable`",
               "PREVIEW_TEST_VALUES": "`skit land preview keys`" if installed else "`skit land preview enable --key <NAME>`"}
    names = list_secrets(slug(root))
    if names is None:
        lines.append("`gh` could not list the repository's Actions secrets; check PREVIEW_FLY_TOKEN by hand")
    else:
        lines += [f"the repository has no {name} secret: the owner's {storing[name]} stores it"
                  for name in needed_secrets(repo) if name not in names]
    if not installed:
        lines.append(f"the previews are not on {default} yet: commit them on a branch, run `make-preview prove`, and hand the "
                     "owner `skit land preview enable`, run in this repository's checkout, which installs them")
    elif policy.PREVIEW_CHECK not in (config or {}).get("checks", []):
        lines.append(f"{policy.PREVIEW_CHECK} is not a required check yet: the owner runs `skit land setup`")
    return tuple(lines)


# --- prove ------------------------------------------------------------------------------------------------------------


SHOOT = """
import sys
from pathlib import Path
sys.path.insert(0, sys.argv[1])
import contracts, shoot
evidence = shoot.capture(contracts.plan_from_json(sys.argv[2]), contracts.result_from_json(sys.argv[3]), Path(sys.argv[4]))
print(contracts.evidence_json(evidence))
"""


def fly_token(flyctl: str) -> str:
    token = os.environ.get("FLY_API_TOKEN") or subprocess.run([flyctl, "auth", "token"], capture_output=True, text=True).stdout.strip()
    if not token:
        raise Refused("no Fly token: set FLY_API_TOKEN to a token of the previews organization, or log flyctl in")
    return token


def needed_secrets(repo) -> list[str]:
    return ["PREVIEW_FLY_TOKEN", *(["PREVIEW_TEST_VALUES"] if repo.runtime_test_keys else [])]


def prove(install: Install, shots: list[list[str]], screenshots: Path, say: Callable[[str], None] = print,
          fly=None, browser: list[str] | None = None, signed_out: bool = False, env: dict | None = None) -> Proof:
    """The staged tree (the index) released to throwaway apps through the workflow's own build, release, health, and
    browser code, photographed into `screenshots`, and destroyed whatever happened. A passing proof is recorded for the
    tree, so `install` can refuse any other."""
    root, env = install.root, os.environ if env is None else env
    outdated = sorted(set(stale(install)) | set(stale(install, staged=True)))
    if outdated:
        raise Refused(f"not the current copy, in the working tree or the index: {', '.join(outdated)}; run `make-preview vendor` "
                      "and stage the result")
    staged_config = git(root, "show", f":{CONTROL}/repository.json", check=False).stdout
    if staged_config != (root / CONTROL / "repository.json").read_bytes():
        raise Refused(f"{CONTROL}/repository.json differs from its staged copy; stage it so the proof is of what you commit")
    repo = repository(root)
    contracts = control(root)
    deploy, fly_module = importlib.import_module("deploy"), importlib.import_module("fly")
    request = contracts.preview_request.from_flags(shots, None if shots else "make-preview prove: the smoke pages only", signed_out)
    try:
        test_values = contracts.test_values(env.get("PREVIEW_TEST_VALUES", ""), repo)
    except contracts.Invalid as e:
        raise Refused(str(e)) from None
    tree = text(root, "write-tree")
    exported = Path(tempfile.mkdtemp(prefix="make-preview-tree-"))
    deploy.extract(git(root, "archive", "--format=tar", tree).stdout, exported, strip_top=False)
    try:
        declaration = contracts.read_app(exported, repo)
        contracts.check_request(declaration, request, repo.limits)
    except contracts.Invalid as e:
        raise Refused(f"the staged tree: {e}") from None
    try:
        for target in declaration.targets:
            deploy.environment(target, "", "", test_values)
    except contracts.StageFailure as e:
        raise Refused(f"the staged tree: {e.summary}; set PREVIEW_TEST_VALUES to the JSON of its test keys") from None
    stamp = int(time.time())
    screenshots.mkdir(parents=True, exist_ok=True)
    log = screenshots / "flyctl.log"
    if fly is None:
        flyctl = os.environ.get("FLYCTL", "flyctl")

        def keep(line: str) -> None:
            with log.open("a") as f:
                f.write(line + "\n")
        fly = fly_module.Fly(fly_token(flyctl), flyctl, print_line=keep)
    holder = f"{root} (pid {os.getpid()}, the tree {tree[:12]}, since {time.strftime('%H:%M:%S', time.localtime(stamp))})"
    with builder_turn(repo.fly_org, holder, say, env):
        existing = fly.apps(repo.fly_org)
        while True:
            number = PROVE_NUMBER + secrets.randbelow(100_000_000)
            apps = [repo.app(number, t.name, i == 0) for i, t in enumerate(declaration.targets)]
            if not existing & set(apps):
                break
        plan = contracts.Plan(contracts.Pull(number, tree, 1, "opened"), request, repo.browser_test_origins)
        say(f"proving the staged tree {tree[:12]} on {', '.join(apps)}")
        try:
            released = deploy.deploy(repo, plan, declaration, exported, contracts.Run(stamp, 1, "make-preview prove"), fly,
                                     lambda: True, number=number, test_values=test_values)
            say(f"healthy at {released.revision}: {', '.join(t.origin for t in released.targets)}")
            python = browser or [os.environ.get("PREVIEW_BROWSER_PYTHON", sys.executable)]
            done = subprocess.run([*python, "-I", "-B", "-c", SHOOT, str(root / CONTROL), contracts.plan_json(plan),
                                   contracts.result_json(released), str(screenshots)], capture_output=True, text=True)
            if done.returncode:
                raise Refused(f"the browser did not run: {done.stderr.strip()[-400:]}\nSet PREVIEW_BROWSER_PYTHON to a Python with "
                              f"{CONTROL}/requirements-browser.txt installed and `playwright install chromium` run.")
            evidence = contracts.evidence_from_json(done.stdout.strip().splitlines()[-1])
        except contracts.StageFailure as e:
            raise Refused(f"the proof failed at {e.stage}: {e.summary}; flyctl's output is in {log}") from None
        finally:
            left = [app for app in apps if not fly.destroy(app)]
            for app in apps:
                say(f"could not destroy {app}: run `flyctl apps destroy {app} --yes`" if app in left else f"destroyed {app}")
        if left:
            raise Refused(f"the proof left {', '.join(left)} on Fly; destroy {'it' if len(left) == 1 else 'them'} and prove again")
    shots = tuple(screenshots / str(s.png) for s in (*evidence.named, *evidence.smoke))
    if not evidence.failures:
        (common_dir(root) / PROOF).write_text(json.dumps({"tree": tree, "at": stamp, "screenshots": [str(p) for p in shots]}) + "\n")
    return Proof(tree, shots, evidence.failures)


@contextlib.contextmanager
def builder_turn(org: str, holder: str, say: Callable[[str], None], env) -> Iterator[None]:
    """This machine's one prove on `org` at a time, since its proofs share the organization's one remote builder and
    contend there until each build times out. The kernel frees the lock when its holder dies."""
    home = Path(env.get("MAKE_PREVIEW_HOME") or Path.home() / ".agents" / "make-preview")
    (home / "locks").mkdir(parents=True, exist_ok=True)
    with (home / "locks" / f"{re.sub(r'[^A-Za-z0-9_.-]', '_', org)}.lock").open("a+") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            lock.seek(0)
            say(f"waiting for the prove of {lock.read().strip() or 'another checkout'} on the Fly organization {org}, "
                "which has one remote builder")
            fcntl.flock(lock, fcntl.LOCK_EX)
            waited = True
        else:
            waited = False
        lock.truncate(0)
        lock.write(holder + "\n")
        lock.flush()
        try:
            if waited:
                say("that prove ended; proving now")
            yield
        finally:
            lock.truncate(0)
            lock.flush()


# --- what the owner's land preview reads -----------------------------------------------------------------------------


@dataclasses.dataclass(frozen=True)
class OwnerNeeds:
    org: str
    secrets: tuple[str, ...]


@dataclasses.dataclass(frozen=True)
class ProvedBranch:
    name: str
    commit: str


def proved_branch(root: Path) -> ProvedBranch | None:
    """A local branch whose head holds the tree the last `prove` passed on, with that head read in the same listing, so
    a later move of the branch carries nothing unproved; or None."""
    record = common_dir(root) / PROOF
    try:
        proved = json.loads(record.read_text()).get("tree") if record.is_file() else None
    except ValueError:
        return None
    if not proved:
        return None
    heads = [line.split(" ", 2) for line in text(root, "for-each-ref", "--format=%(tree) %(objectname) %(refname:short)",
                                                  "refs/heads").splitlines()]
    return next((ProvedBranch(name, commit) for tree, commit, name in sorted(heads, key=lambda h: h[2]) if tree == proved), None)


def proof_exists(root: Path) -> bool:
    return (common_dir(root) / PROOF).is_file()


def owner_needs(root: Path, ref: str) -> OwnerNeeds:
    """The Fly organization and the repository secrets the previews at `ref` need, from its vendored repository.json."""
    done = git(root, "show", f"{ref}:{CONTROL}/repository.json", check=False)
    if done.returncode:
        raise Refused(f"{ref} has no {CONTROL}/repository.json: run `make-preview vendor`")
    try:
        data = json.loads(done.stdout)
    except ValueError as e:
        raise Refused(f"{CONTROL}/repository.json at {ref} does not parse: {e}") from None
    org, keys = data.get("preview_org") if isinstance(data, dict) else None, (data or {}).get("runtime_test_keys") or []
    if not isinstance(org, str) or not org or PLACEHOLDER.fullmatch(org):
        raise Refused(f"{CONTROL}/repository.json at {ref} names no preview_org: run `make-preview vendor --org <org>`")
    return OwnerNeeds(org, ("PREVIEW_FLY_TOKEN", *(("PREVIEW_TEST_VALUES",) if keys else ())))


CHECK_TEST_VALUES = """
import sys
from pathlib import Path
sys.path.insert(0, sys.argv[1])
import contracts
try:
    contracts.test_values(sys.stdin.read(), contracts.read_repository(Path(sys.argv[1]) / "repository.json", 1, sys.argv[2], ""))
except contracts.Invalid as e:
    print(e)
    raise SystemExit(1)
"""


def token_ready(env: dict, run: Callable = subprocess.run) -> str | None:
    """Why setup could not make a Fly token, or None: PREVIEW_FLY_TOKEN is set, or flyctl is logged in."""
    if env.get("PREVIEW_FLY_TOKEN"):
        return None
    try:
        done = run([env.get("FLYCTL", "flyctl"), "auth", "whoami"], capture_output=True, text=True)
    except OSError:
        return "flyctl is not installed: install it and run `fly auth login`, or set PREVIEW_FLY_TOKEN"
    return None if done.returncode == 0 else "flyctl is not logged in: run `fly auth login`, or set PREVIEW_FLY_TOKEN"


def test_values_problem(root: Path, ref: str, slug_: str, env: dict) -> str | None:
    """Why PREVIEW_TEST_VALUES cannot be stored, or None: it is unset, or this skill's own control refuses it against the
    repository.json at `ref`. No code from the repository runs."""
    value = env.get("PREVIEW_TEST_VALUES")
    if not value:
        return "set PREVIEW_TEST_VALUES to the JSON of the test keys repository.json allows"
    config = git(root, "show", f"{ref}:{CONTROL}/repository.json", check=False)
    if config.returncode:
        return f"{ref} has no {CONTROL}/repository.json"
    return _test_values_refused(value, config.stdout, slug_)


def new_test_values_problem(values: dict[str, str], slug_: str) -> str | None:
    """Why these test values would be refused once repository.json allows their keys, or None: for values the owner
    enters before the agent that declares them has run."""
    config = json.loads((ASSETS / CONTROL / "repository.json").read_text())
    config.update(name="preview", preview_org="preview", region="nrt", runtime_test_keys=sorted(values))
    return _test_values_refused(json.dumps(values), json.dumps(config).encode(), slug_)


def _test_values_refused(value: str, config: bytes, slug_: str) -> str | None:
    with tempfile.TemporaryDirectory(prefix="make-preview-control-") as tmp:
        folder = Path(tmp) / CONTROL
        folder.mkdir(parents=True)
        for rel, data in generated().items():
            if rel.startswith(CONTROL + "/"):
                (Path(tmp) / rel).write_bytes(data)
        (folder / "repository.json").write_bytes(config)
        done = subprocess.run([sys.executable, "-I", "-c", CHECK_TEST_VALUES, str(folder), slug_], input=value,
                              capture_output=True, text=True)
    return None if done.returncode == 0 else (done.stdout or done.stderr).strip()[:300]


def secret_value(name: str, needs: OwnerNeeds, slug_: str, env: dict, run: Callable = subprocess.run) -> str:
    """The value setup stores as `name`: PREVIEW_TEST_VALUES from the environment, PREVIEW_FLY_TOKEN from it or else a new
    token of the previews organization from the owner's flyctl login. Never printed."""
    if name != "PREVIEW_FLY_TOKEN":
        return env[name]
    if env.get(name):
        return env[name]
    done = run([env.get("FLYCTL", "flyctl"), "tokens", "create", "org", "-o", needs.org, "-n", f"land previews: {slug_}"],
               capture_output=True, text=True)
    token = done.stdout.strip() if done.returncode == 0 else ""
    if not token:
        raise Refused(f"flyctl could not create a token of {needs.org}: {done.stderr.strip()[:300]}")
    return token


def parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="make-preview", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest="command", required=True)
    sub.add_parser("status", help="what the repository lacks")
    v = sub.add_parser("vendor", help="write the vendored files; the flags set repository.json")
    v.add_argument("--name", help="the prefix of every preview app's name")
    v.add_argument("--org", help="the Fly organization that holds previews")
    v.add_argument("--region", help="the Fly region previews run in")
    v.add_argument("--key", action="append", default=[], help="a runtime test key app.json may name")
    v.add_argument("--origin", action="append", default=[], help="an https origin the browser may reach besides the preview")
    pr = sub.add_parser("prove", help="release the staged tree to throwaway apps and photograph it")
    pr.add_argument("--shot", action="append", nargs="+", default=[], metavar="PATH [SELECTOR]",
                    help="a page to photograph besides the smoke pages; repeat for more")
    pr.add_argument("--signed-out", action="store_true", help="photograph the named shots signed out, as for an auth change")
    pr.add_argument("--out", help="where the screenshots go; a new folder by default")
    return p


def run_command(args: argparse.Namespace, install: Install) -> int:
    if args.command == "status":
        lines = status(install)
        print("\n".join(f"- {line}" for line in lines) or "The previews are installed and current; nothing to do.")
        return 1 if lines else 0
    if args.command == "vendor":
        changed = vendor(install, args)
        print("\n".join(f"wrote {path}" for path in changed) or "Nothing to do: every vendored file is current.")
        return 0
    folder = Path(args.out) if args.out else Path(tempfile.mkdtemp(prefix="make-preview-shots-"))
    proof = prove(install, args.shot, folder, signed_out=args.signed_out)
    print("\n".join([*(f"screenshot: {shot}" for shot in proof.screenshots), *(f"failed: {f}" for f in proof.failures)]))
    print(f"Proved the tree {proof.staged_tree[:12]}." if not proof.failures else "The proof failed; nothing was recorded.")
    return 1 if proof.failures else 0


def main(argv: list[str] | None = None) -> int:
    sys.stdout.reconfigure(line_buffering=True)
    args = parser().parse_args(argv)
    top = subprocess.run(["git", "rev-parse", "--show-toplevel"], capture_output=True, text=True)
    if top.returncode:
        print("make-preview: run it inside the repository's checkout")
        return 2
    try:
        return run_command(args, Install(Path(top.stdout.strip())))
    except (Refused, ValueError) as e:
        print(f"make-preview {args.command}: {e}")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
