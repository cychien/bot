#!/usr/bin/env python3
"""The owner's side of a repository's previews.

  status              what the repository lacks, in order; nothing once its previews are installed and current
  vendor              write the workflow, .preview/control/, and the AGENTS.md rule; scaffold .preview/ when absent
  prove               release the staged tree to throwaway apps with the workflow's own code, photograph it, destroy them

The proved branch reaches GitHub through land: `land next` opens its pull request as the bot, after the owner's own
push when the branch adds or changes the workflow, which the bot may not push. Once the workflow is on the default
branch, previews are on.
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
LAND_POLICY = ".github/workflows/land-policy.yml"
PREVIEWS_POLICY_MARK = "def read_boot("  # in land/policy since previews are its own switch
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
ENV_FILE = ".env.preview"
ENV_EXAMPLE = ".env.preview.example"
ENV_HEADER = """\
# The test-mode keys this repository's previews use. Copy this file to .env.preview, which git ignores, fill in each
# value, and run `gh secret set -f .env.preview`: each line becomes a repository secret the next preview reads. A key
# left empty runs its service switched off. Never put a live key here."""
GATEWAY_CONFIG = Path.home() / ".agents" / "gateway" / "config.json"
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
    gateway = getattr(args, "gateway", None) or updated.get("gateway") or connected_gateway()
    if gateway:
        updated["gateway"] = gateway.rstrip("/")
    return updated


def connected_gateway() -> str:
    """The gateway this machine is connected to, which hands the workflow its Fly token; "" when none is."""
    config = GATEWAY_CONFIG
    try:
        url = json.loads(config.read_text()).get("url") if config.is_file() else ""
    except (OSError, ValueError, AttributeError):
        return ""
    return url.rstrip("/") if isinstance(url, str) and re.fullmatch(r"https://[a-z0-9.-]+(?::[0-9]{1,5})?/?", url) else ""


def env_example(existing: str, keys) -> str:
    """`.env.preview.example`: the header, then one empty `PREVIEW_TEST_<KEY>=` line per key, each under the comment that
    says where its test-mode value comes from, kept from `existing`. A value written into the example is never kept."""
    comments: dict[str, list[str]] = {}
    block: list[str] = []
    for line in existing.splitlines():
        found = re.fullmatch(r"PREVIEW_TEST_([A-Z][A-Z0-9_]*)=.*", line.strip())
        if found:
            comments[found.group(1)], block = block, []
        elif line.strip().startswith("#"):
            block.append(line)
        else:
            block = []
    blocks = [ENV_HEADER]
    for key in sorted(keys):
        comment = comments.get(key) or [f"# {key}: <where the owner gets a test-mode value>"]
        blocks.append("\n".join([*comment, f"PREVIEW_TEST_{key}="]))
    return "\n\n".join(blocks) + "\n"


def read_env_file(path: Path) -> dict[str, str]:
    """`NAME=value` lines, read as `gh secret set -f` (godotenv) reads them: comments and blank lines skipped, a single-quoted
    value taken as written, an unquoted one cut at ` #`. A `$` or `\\` outside single quotes is refused, because godotenv
    expands or unescapes it, and prove would test another value than the one the secret gets."""
    values = {}
    for number, line in enumerate(path.read_text().splitlines() if path.is_file() else (), 1):
        name, sep, value = line.strip().removeprefix("export ").partition("=")
        if not sep or not name or name.startswith("#"):
            continue
        value = value.strip()
        quote = value[:1] if value[:1] in ("'", '"') else ""
        if quote and quote in value[1:]:
            value = value[1:value.index(quote, 1)]
        elif " #" in value or "\t#" in value:
            value = value[:min(i for i in (value.find(" #"), value.find("\t#")) if i >= 0)].rstrip()
        if quote != "'":
            if "$" in value or "\\" in value:
                raise Refused(f"{path.name} line {number}: {name.strip()} holds a $ or a backslash, which `gh secret set -f` "
                              "would expand; put the value in single quotes")
        values[name.strip()] = value
    return values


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
    config_data = repository_config(existing, args, install.assets)
    write(f"{CONTROL}/repository.json", (json.dumps(config_data, indent=2) + "\n").encode())
    if config_data.get("runtime_test_keys"):
        example = root / ENV_EXAMPLE
        write(ENV_EXAMPLE, env_example(example.read_text() if example.is_file() else "", config_data["runtime_test_keys"]).encode())
        ignore = root / ".gitignore"
        ignored = ignore.read_text() if ignore.is_file() else ""
        if ENV_FILE not in (line.strip().lstrip("/") for line in ignored.splitlines()):
            write(".gitignore", (ignored + ("" if not ignored or ignored.endswith("\n") else "\n") + ENV_FILE + "\n").encode())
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
    """What the repository lacks, in order, or () when its previews are installed and current."""
    root = install.root
    default = default_branch(root)
    git(root, "fetch", "--quiet", "origin", default, check=False)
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
    names = list_secrets(slug(root))
    if names is None:
        lines.append("`gh` could not list the repository's Actions secrets; check the PREVIEW_TEST_ ones by hand")
    else:
        if not repo.gateway and "PREVIEW_FLY_TOKEN" not in names:
            lines.append("no Fly token: repository.json names no gateway and the repository has no PREVIEW_FLY_TOKEN secret; "
                         "connect this machine to the gateway (`guard.py gateway connect`) and run `make-preview vendor`")
        missing = [contracts.test_secret(key) for key in sorted(repo.runtime_test_keys) if contracts.test_secret(key) not in names]
        if missing:
            lines.append(f"the repository has no {', '.join(missing)} secret, so those services run switched off: the owner fills "
                         f"{ENV_FILE} from {ENV_EXAMPLE} and runs `gh secret set -f {ENV_FILE}`")
    gate = on_default(root, LAND_POLICY)
    if gate is not None and PREVIEWS_POLICY_MARK not in gate:
        lines.append(f"land's setup on {default} predates previews: its policy will not wait for preview/boot, and on a public "
                     "repository GitHub will not run the preview workflow; the owner runs `skit land setup` here once")
    if on_default(root, WORKFLOW) is None:
        lines.append(f"the previews are not on {default} yet: commit them on a branch, run `make-preview prove`, and open the pull "
                     f"request with `land next`; when the branch adds or changes {WORKFLOW}, the owner pushes it first with "
                     "`! git push -u origin <branch>`, since the bot may not push a workflow")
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


def prove(install: Install, shots: list[list[str]], screenshots: Path, say: Callable[[str], None] = print,
          fly=None, browser: list[str] | None = None, signed_out: bool = False, env: dict | None = None) -> Proof:
    """The staged tree (the index) released to throwaway apps through the workflow's own build, release, health, and
    browser code, photographed into `screenshots`, and destroyed whatever happened. Test values come from `.env.preview`,
    as the workflow's come from the secrets it sets; a key with none runs switched off in both."""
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
    given = {**read_env_file(root / ENV_FILE), **{k: v for k, v in env.items() if k.startswith(contracts.TEST_SECRET_PREFIX)}}
    try:
        test_values = contracts.test_values(given, repo)
    except contracts.Invalid as e:
        raise Refused(f"{ENV_FILE}: {e}") from None
    tree = text(root, "write-tree")
    exported = Path(tempfile.mkdtemp(prefix="make-preview-tree-"))
    deploy.extract(git(root, "archive", "--format=tar", tree).stdout, exported, strip_top=False)
    try:
        declaration = contracts.read_app(exported, repo)
        contracts.check_request(declaration, request, repo.limits)
    except contracts.Invalid as e:
        raise Refused(f"the staged tree: {e}") from None
    off = deploy.waiting(declaration, test_values)
    if off:
        say(f"switched off for want of a value in {ENV_FILE}: {', '.join(contracts.test_secret(key) for key in off)}")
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
    return Proof(tree, tuple(screenshots / str(s.png) for s in (*evidence.named, *evidence.smoke)), evidence.failures)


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
    v.add_argument("--gateway", help="the gateway that hands the workflow its Fly token; this machine's by default")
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
    print(f"Proved the tree {proof.staged_tree[:12]}." if not proof.failures else "The proof failed.")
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
