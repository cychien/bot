#!/usr/bin/env python3
"""The provisioning steps that run on a project Sprite, each idempotent. project.py uploads this file with scp and runs
one step per guest SSH command; it needs only the Sprite's own python3 and sprite-env.

usage: remote.py secret NAME < value
       remote.py claude --tools URL
       remote.py env --gateway URL --telemetry URL
       remote.py repos URL [URL ...]
       remote.py land --relay URL URL [URL ...]
       remote.py box --sprite NAME --url URL --project NAME --dir-name NAME --desk URL --tools URL --telemetry URL
                     --gateway URL --doorbell-port PORT [--codex-version VERSION]
       remote.py screen
       remote.py preview [--remove]
       remote.py check --user NAME [--parked] [--plain]
"""
import argparse
import getpass
import hashlib
import json
import os
import pathlib
import shlex
import shutil
import subprocess
import sys
import re
import tarfile
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request

SECRETS = ("BOT_TOKEN",)
# A token limited to one Sprite cannot set its URLs public; the gateway does that now. The Claude token stays in the
# account's Vault: Claude Code reaches its model through the gateway's proxy with the bot token alone.
RETIRED_SECRETS = ("SPRITE_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN")
MODEL_AUTH = {"kind": "gateway"}
IMAGE_BACKUP = ".claude.image"
PROFILE_LINE = '[ -f "$HOME/.agents/env.sh" ] && . "$HOME/.agents/env.sh"'
HOLD = {"graceS": 60, "processGraceS": 21600}
PREVIEW_USER = "preview"
PREVIEW_ROOT = pathlib.Path("/srv/preview")
PREVIEW_RUNTIME_MOUNT = pathlib.Path("/run/preview-runtime")
PREVIEW_TOOLS = pathlib.Path("/opt/preview/tools")
PLAYWRIGHT = "1.66.0"
NODE_BIN = "/usr/local/share/mise/installs/node/26/bin"
PREVIEW_SERVICE = re.compile(r"[a-z0-9](?:-?[a-z0-9])*-pr-[1-9][0-9]{0,9}(?:-(?=.{1,16}$)[a-z](?:-?[a-z0-9])*)?")
GITHUB_URL = re.compile(r"(?:https://github\.com/|git@github\.com:|ssh://git@github\.com/)([\w.-]+)/([\w.-]+?)(?:\.git)?/?")


class Failed(Exception):
    pass


def repo_name(url):
    name = url.rstrip("/").rsplit("/", 1)[-1].rsplit(":", 1)[-1]
    name = name[:-4] if name.endswith(".git") else name
    if not name or name.startswith("."):
        raise Failed(f"cannot name a folder after {url}")
    return name


def without_credentials(url):
    """`url` without the credentials in it. An SSH login name such as git@ is not one."""
    parts = urllib.parse.urlsplit(url)
    if parts.password is None and not (parts.scheme in ("http", "https") and parts.username is not None):
        return url
    return parts._replace(netloc=parts.netloc.rsplit("@", 1)[1]).geturl()


def check_repo_url(url):
    """Credentials in a repository URL would be printed, kept in a failed command's error, and stored as the clone's
    origin."""
    bare = without_credentials(url)
    if bare != url:
        raise Failed(f"{bare}: the URL carries credentials; use one without them (a private repository gets its "
                     "credentials another way)")


def home():
    return pathlib.Path.home()


def agents():
    return home() / ".agents"


def kept():
    """Where a Sprite keeps these steps; the gateway runs `bot` from here (services/gateway/src/bots.ts)."""
    return agents() / "sprites" / "remote.py"


def skills_updated():
    return agents() / "sprites" / "skills-updated"


def private_dir(path):
    path.mkdir(parents=True, exist_ok=True)
    path.chmod(0o700)
    return path


def write(path, text, mode=0o644):
    """Replace `path` atomically, created with `mode` from the start so a secret is never readable by others."""
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.")
    try:
        os.fchmod(fd, mode)
        with os.fdopen(fd, "w") as f:
            f.write(text)
        os.replace(tmp, path)
    except BaseException:
        pathlib.Path(tmp).unlink(missing_ok=True)
        raise


def read_json(path):
    try:
        return json.loads(path.read_text())
    except FileNotFoundError:
        return {}


def write_json(path, value, mode=0o644):
    write(path, json.dumps(value, indent=2) + "\n", mode)


def run(argv, **kw):
    r = subprocess.run(argv, capture_output=True, text=True, **kw)
    if r.returncode != 0:
        raise Failed(f"{shlex.join(argv)} exited {r.returncode}: {r.stderr.strip()}")
    return r.stdout


def fingerprint(paths, revision=""):
    digest = hashlib.sha256()
    for path in paths:
        digest.update(path.read_bytes() if path.exists() else b"")
        digest.update(b"\0")
    digest.update(revision.encode())
    return digest.hexdigest()


def unique(path):
    candidate, n = path, 2
    while candidate.exists():
        candidate, n = path.with_name(f"{path.name}-{n}"), n + 1
    return candidate


def secret(name):
    if name not in SECRETS:
        raise Failed(f"unknown secret {name}")
    value = sys.stdin.read().strip()
    if not value or "\n" in value:
        raise Failed(f"{name}: the file must hold the value on one line")
    write(private_dir(agents() / "secrets") / name, value + "\n", 0o600)
    print(f"secret {name}: written")


# What the Sprites image itself sets: every session here is headless, so no prompt could be answered.
PERMISSION_MODE = "bypassPermissions"

def has_secret(name):
    if name not in SECRETS:
        raise Failed(f"unknown secret {name}")
    path = agents() / "secrets" / name
    print("yes" if path.is_file() and path.read_text().strip() else "no")


# Claude Code adds its own co-author line to every commit and pull request unless told not to, which the owner's
# AGENTS.md forbids; its reminder to add one would otherwise contradict that file in every session.
NO_ATTRIBUTION = {"commit": "", "pr": ""}


def commit_as(name, email):
    """Commits made here are the owner's: the bot only lands them."""
    if name and email:
        run(["git", "config", "--global", "user.name", name])
        run(["git", "config", "--global", "user.email", email])
        print(f"git: commits as {name} <{email}>")


def no_attribution():
    path = home() / ".claude" / "settings.json"
    settings = read_json(path)
    if settings.get("attribution") != NO_ATTRIBUTION:
        settings["attribution"] = NO_ATTRIBUTION
        write_json(path, settings)


def claude(tools, git_name=None, git_email=None):
    """Move the image's preinstalled Claude Code configuration aside once, then keep ours: bypassPermissions, as the
    Sprites image sets it, since every session here runs headless with nobody to answer a prompt (skit's hooks still
    hold every rule), and the tools MCP server with the bot token read from the environment. Settings are merged, so skit's hooks survive a
    rerun."""
    marker = agents() / "sprites" / "claude-replaced"
    config, state_file = home() / ".claude", home() / ".claude.json"
    first_install = not marker.exists()
    if first_install:
        if config.exists() or state_file.exists():
            backup = unique(home() / IMAGE_BACKUP)
            backup.mkdir()
            if config.exists():
                shutil.move(str(config), str(backup / ".claude"))
            if state_file.exists():
                shutil.copy2(state_file, backup / ".claude.json")
            print(f"claude: the image's configuration moved to {backup}")
        write(marker, "")
    config.mkdir(exist_ok=True)
    settings = read_json(config / "settings.json")
    settings.pop("permissionMode", None)
    settings.setdefault("permissions", {})["defaultMode"] = PERMISSION_MODE
    settings["attribution"] = NO_ATTRIBUTION
    write_json(config / "settings.json", settings)
    commit_as(git_name, git_email)
    state = read_json(state_file)
    state["bypassPermissionsModeAccepted"] = True
    if first_install:
        state["mcpServers"] = {}
    state.setdefault("mcpServers", {})["tools"] = {"type": "http", "url": tools, "headers": {"Authorization": "Bearer ${BOT_TOKEN}"}}
    write_json(state_file, state, 0o600)
    print("claude: settings and the tools MCP server written")


def box_identity():
    return f'export BOT_TOKEN="$(cat {shlex.quote(str(agents() / "secrets" / "BOT_TOKEN"))})"'


def env(gateway):
    wrapper = agents() / "box" / "run"
    if wrapper.is_file():
        lines = wrapper.read_text().splitlines()
        if box_identity() not in lines:
            if not lines or not lines[-1].startswith("exec "):
                raise Failed("unrecognized box wrapper")
            write(wrapper, "\n".join([*lines[:-1], box_identity(), lines[-1]]) + "\n", 0o700)
    secrets = agents() / "secrets"
    lines = [
        f'[ -n "$BOT_GATEWAY_URL" ] || export BOT_GATEWAY_URL={shlex.quote(gateway)}',
        f'export PATH="{home() / ".local" / "bin"}:$PATH"',
    ]
    write(agents() / "env.sh", "\n".join(lines) + "\n")
    for name in RETIRED_SECRETS:
        (secrets / name).unlink(missing_ok=True)
    profiles = [home() / ".profile", home() / ".bashrc"]
    profiles += [p for p in (home() / ".bash_profile", home() / ".zshrc") if p.exists()]
    for profile in profiles:
        text = profile.read_text() if profile.exists() else ""
        if PROFILE_LINE not in text.splitlines():
            write(profile, text + ("" if not text or text.endswith("\n") else "\n") + PROFILE_LINE + "\n")
    print(f"env: {agents() / 'env.sh'} and {len(profiles)} shell profiles")


def repos(urls):
    for url in urls:
        check_repo_url(url)
    for url in urls:
        dest = home() / repo_name(url)
        if (dest / ".git").is_dir():
            origin = run(["git", "-C", str(dest), "remote", "get-url", "origin"]).strip()
            if origin != url:
                raise Failed(f"{dest} is a clone of {without_credentials(origin)}, not {url}")
            print(f"repos: {dest} already cloned")
        elif dest.exists():
            raise Failed(f"{dest} exists and is not a clone of {url}")
        else:
            run(["git", "clone", "--quiet", url, str(dest)])
            print(f"repos: cloned {url} into {dest}")


def skit_checkout():
    return agents() / "skit" / "source"


def runner_json():
    return agents() / "land" / "runner.json"


def github_slug(url):
    found = GITHUB_URL.fullmatch(url)
    return f"{found[1]}/{found[2]}" if found else None


def land(relay, urls):
    """runner.json for each clone whose default branch has land's setup, so the box drains their land work; with none,
    no runner.json, so the box tells the Desk it holds no repository."""
    pairs = []
    for url in urls:
        slug, dest = github_slug(url), home() / repo_name(url)
        if not slug:
            continue
        run(["git", "-C", str(dest), "fetch", "--quiet", "origin"])
        subprocess.run(["git", "-C", str(dest), "remote", "set-head", "origin", "--auto"], capture_output=True)
        if subprocess.run(["git", "-C", str(dest), "cat-file", "-e", "origin/HEAD:.github/land.json"],
                          capture_output=True).returncode == 0:
            pairs.append((slug, dest))
    if not pairs:
        runner_json().unlink(missing_ok=True)
        print("land: no repository here ran land setup")
        return
    script = skit_checkout() / "skills" / "shared" / "land" / "scripts" / "land.py"
    run([sys.executable, str(script), "runner", "install", "--relay", relay,
         *(arg for slug, dest in pairs for arg in ("--repo", f"{slug}={dest}")), "--apply"])
    print(f"land: the box works land for {', '.join(slug for slug, _ in pairs)}")


def service(name, argv, http_port, reads=(), revision=""):
    """Register a Sprite service, or replace one whose definition differs (`services create` replaces in place). An
    identical one keeps running, restarted when a file in `reads` or the `revision` of the code it runs changed since it
    last started, or when nothing answers on its port (the guest API shows only the state it was asked for). Their
    fingerprint is recorded only once the service started on them, so a restart that failed is done by the next run."""
    stamp = agents() / "sprites" / f"{name}.started-with"
    started_with = fingerprint(reads, revision) + "\n"
    got = subprocess.run(["sprite-env", "services", "get", name], capture_output=True, text=True)
    have = json.loads(got.stdout).get("service", {}) if got.returncode == 0 else {}
    if ((have.get("process") or {}).get("argv"), (have.get("endpoint") or {}).get("port")) == (list(argv), http_port):
        changed = not stamp.exists() or stamp.read_text() != started_with
        silent = not changed and not answers(http_port)
        if changed or silent:
            run(["sprite-env", "services", "restart", name])
        write(stamp, started_with, 0o600)
        print(f"service {name}: {'restarted' if changed else 'restarted, as it did not answer' if silent else 'unchanged'}")
        return
    run(["sprite-env", "services", "create", name, "--http-port", str(http_port), "--restart", "always", "--", *argv])
    write(stamp, started_with, 0o600)
    print(f"service {name}: {'replaced' if have.get('process') else 'created'}")


def trust(folder):
    """The owner's terminal opens the harness's own TUI in the project's folder: trust it up front in Claude Code and
    in Codex, and mark Claude Code's first-run setup done, so the TUI opens on the conversation rather than on a trust
    question or a theme picker."""
    state_file = home() / ".claude.json"
    state = read_json(state_file)
    project = state.setdefault("projects", {}).setdefault(str(folder), {})
    if project.get("hasTrustDialogAccepted") is not True or state.get("hasCompletedOnboarding") is not True:
        project["hasTrustDialogAccepted"] = True
        state["hasCompletedOnboarding"] = True
        write_json(state_file, state, 0o600)
    codex = home() / ".codex" / "config.toml"
    table = f"[projects.{json.dumps(str(folder))}]"
    text = codex.read_text() if codex.exists() else ""
    if table not in text:
        codex.parent.mkdir(exist_ok=True)
        write(codex, (text.rstrip("\n") + "\n\n" if text.strip() else "") + f'{table}\ntrust_level = "trusted"\n')


LAUNCHER = "services/box/src/runtime/launcher.ts"
RUNTIME_FILES = ("services/box/package.json", "services/box/src", "services/chat/src/wire.ts",
                 "services/sprites/remote.py", "abilities")


def runtime_base(commit, stream, *, rebuild=False):
    folder = private_dir(agents() / "box" / "runtime")
    base = folder / "base"
    if base.exists() and not rebuild:
        return base / LAUNCHER
    if not re.fullmatch("[0-9a-f]{40}", commit):
        raise Failed("invalid runtime commit")
    with tempfile.TemporaryDirectory(dir=folder) as tmp:
        stage = pathlib.Path(tmp) / "base"
        with tarfile.open(fileobj=stream, mode="r|") as archive:
            for item in archive:
                if not item.isfile():
                    continue
                if ".." in pathlib.PurePosixPath(item.name).parts or not (
                        item.name in RUNTIME_FILES or item.name.startswith(("services/box/src/", "abilities/"))):
                    raise Failed("invalid runtime file")
                write(stage / item.name, archive.extractfile(item).read().decode(), 0o700 if item.name.endswith(".sh") else 0o600)
        required = (LAUNCHER, "services/box/src/main.ts", "services/box/package.json", "services/chat/src/wire.ts")
        if not all((stage / name).is_file() for name in required):
            raise Failed("incomplete runtime archive")
        write(stage / "commit", commit + "\n")
        previous = pathlib.Path(tmp) / "previous"
        if base.exists():
            base.rename(previous)
        try:
            stage.rename(base)
        except OSError:
            if previous.exists():
                previous.rename(base)
            raise
    return base / LAUNCHER


def runtime_command(node, launcher):
    return [f"export BOX_LIBRARY_ROOT={shlex.quote(str(skit_checkout()))}",
            f"exec {shlex.quote(node)} {shlex.quote(str(launcher))}"]


def adopt_runtime(commit):
    wrapper = agents() / "box" / "run"
    if not wrapper.is_file():
        raise Failed("this machine has no box service wrapper")
    lines = wrapper.read_text().splitlines()
    command = shlex.split(lines[-1])
    if len(command) == 3 and command[-1].endswith("/runtime/base/" + LAUNCHER):
        print("runtime: already installed")
        return
    if len(command) != 4 or command[0] != "exec" or command[2:] != [str(skit_checkout() / "services/box/src/main.ts"), "run"]:
        raise Failed("unrecognized box wrapper")
    launcher = runtime_base(commit, sys.stdin.buffer)
    write(wrapper.with_suffix(".before-runtime"), wrapper.read_text(), 0o700)
    write(wrapper, "\n".join([*lines[:-1], *runtime_command(command[1], launcher)]) + "\n", 0o700)
    print("runtime: installed for the next service start, running box untouched")


def install_codex(node, checkout, folder, version):
    script = """
import { pinCli } from "./scripts/release-runtime.mjs";
import { install, tarball } from "./services/box/src/runtime/artifacts.ts";
const [root, version] = process.argv.slice(2);
const pin = await pinCli("codex", version);
const url = tarball("codex", version);
console.log(await install(root, "codex", pin, () => fetch(url, { redirect: "error", signal: AbortSignal.timeout(300_000) })));
"""
    root = folder / "runtime" / "baseline"
    binary = run([node, "--input-type=module", "-", str(root), version], cwd=checkout, input=script).strip()
    if not binary or not os.access(binary, os.X_OK):
        raise Failed(f"Codex {version} was not installed")
    return binary


def box(a):
    checkout = skit_checkout()
    main = checkout / "services" / "box" / "src" / "main.ts"
    if not main.exists():
        raise Failed(f"{main} is missing: the checkout has no box; pick a ref that has it with --ref")
    node = shutil.which("node")
    if not node:
        raise Failed("node is not on PATH")
    sprite_env = shutil.which("sprite-env")
    if not sprite_env:
        raise Failed("sprite-env is not on PATH: this is not a Sprite")
    folder = private_dir(agents() / "box")
    codex = install_codex(node, checkout, folder, a.codex_version) if a.codex_version else None
    project_dir = home() / a.dir_name
    project_dir.mkdir(exist_ok=True)
    trust(project_dir)
    write_json(folder / "config.json", {
        "sprite": a.sprite,
        "url": a.url,
        "project": {"name": a.project, "dir": str(project_dir)},
        "desk": a.desk,
        "tools": a.tools,
        "telemetry": a.telemetry,
        "gateway": a.gateway,
        "claude": shutil.which("claude") or "claude",
        **({"codex": codex} if codex else {}),
        "modelAuth": MODEL_AUTH,
        "hold": {**HOLD, "doorbellPort": a.doorbell_port},
        "spriteEnv": sprite_env,
    })
    wrapper = folder / "run"
    commit = run(["git", "-C", str(checkout), "rev-parse", "HEAD"]).strip()
    template = a.sprite in ("bot-template", "bot-template-dev") and a.project == "template"
    managed = (checkout / LAUNCHER).is_file() or (folder / "runtime/base" / LAUNCHER).is_file()
    if managed:
        launcher = folder / "runtime/base" / LAUNCHER
        if template or not launcher.is_file():
            with tempfile.TemporaryFile() as archive:
                subprocess.run(["git", "-C", str(checkout), "archive", commit, *RUNTIME_FILES], stdout=archive, check=True)
                archive.seek(0)
                runtime_base(commit, archive, rebuild=template)
            if template:
                (folder / "runtime/state.json").unlink(missing_ok=True)
        command = runtime_command(node, launcher)
    else:
        command = [f"exec {shlex.quote(node)} {shlex.quote(str(main))} run"]
    stamp = shlex.quote(str(skills_updated()))
    daily = [f'[ -n "$(find {stamp} -mmin -1440 2>/dev/null)" ] || '
             f'(python3 {shlex.quote(str(skit_checkout() / "skit" / "skit.py"))} update >/dev/null 2>&1 && touch {stamp}) &'
             ] if a.daily_skills_update else []
    write(wrapper, "\n".join([
        "#!/bin/sh",
        f"export HOME={shlex.quote(str(home()))}",
        f". {shlex.quote(str(agents() / 'env.sh'))}",
        *daily,
        f"cd {shlex.quote(str(project_dir))}",
        box_identity(),
        *command,
    ]) + "\n", 0o700)
    if a.daily_skills_update:
        write(skills_updated(), "")
    reads = [folder / "config.json", wrapper, agents() / "env.sh", runner_json(), *(agents() / "secrets" / n for n in SECRETS)]
    service("http", [str(wrapper)], a.doorbell_port, reads=reads, revision="managed" if managed else commit)


def screen():
    """What the bot's screen needs, put there by the box's own installer. A machine without it runs that the first time
    the screen is opened, which takes about a minute."""
    installer = skit_checkout() / "services" / "box" / "src" / "desktop" / "install.sh"
    if not installer.is_file():
        raise Failed(f"{installer} is missing: the checkout has no screen; pick a ref that has it with --ref")
    run(["sh", str(installer)])
    print("screen: Chrome, its display and the fonts are installed")


def jail_script():
    return skit_checkout() / "services" / "box" / "src" / "preview" / "jail.sh"


def services_list():
    return json.loads(run(["sprite-env", "services", "list"])).get("services", {})


def is_preview(name, definition):
    """Whether a service is one the preview runtime registered: named like a preview and started by the box's own
    jail launcher on the port the platform sends its URL to, so whatever that URL reaches runs jailed. Only such a
    service may be public."""
    argv = (definition.get("process") or {}).get("argv") or []
    port = (definition.get("endpoint") or {}).get("port")
    return bool(PREVIEW_SERVICE.fullmatch(name)) and argv == ["sudo", str(jail_script()), name, str(port)]


def preview(remove=False):
    """What the preview runtime needs outside /home/sprite, each step a no-op the second time: the system user `preview`
    (home PREVIEW_ROOT, no login shell, in no group), PREVIEW_ROOT owned by it, and PREVIEW_RUNTIME_MOUNT, an empty
    root-owned folder jail.sh copies the runtime into. The Coding ability runs it, and with `remove` takes all of it away
    again; a machine that is not a Sprite has no previews, so there it does nothing."""
    if not shutil.which("sprite-env"):
        print("previews: not a Sprite, so there is nothing to prepare")
        return
    if remove:
        for name, definition in sorted(services_list().items()):
            if is_preview(name, definition):
                run(["sprite-env", "services", "delete", name])
        if subprocess.run(["id", "-u", PREVIEW_USER], capture_output=True).returncode == 0:
            run(["sudo", "userdel", PREVIEW_USER])
        run(["sudo", "rm", "-rf", str(PREVIEW_ROOT), str(PREVIEW_RUNTIME_MOUNT), str(PREVIEW_TOOLS)])
        shutil.rmtree(agents() / "preview", ignore_errors=True)
        return
    script = jail_script()
    if not script.is_file():
        raise Failed(f"{script} is not there: the skit checkout predates previews")
    if subprocess.run(["id", "-u", PREVIEW_USER], capture_output=True).returncode != 0:
        run(["sudo", "useradd", "--system", "--user-group", "--home-dir", str(PREVIEW_ROOT), "--no-create-home",
             "--shell", "/usr/sbin/nologin", PREVIEW_USER])
    run(["sudo", "install", "-d", "-m", "750", "-o", PREVIEW_USER, "-g", PREVIEW_USER, str(PREVIEW_ROOT)])
    run(["sudo", "install", "-d", "-m", "755", "-o", "root", "-g", "root", str(PREVIEW_RUNTIME_MOUNT)])
    private_dir(agents() / "preview")
    browser_tools()


def browser_tools():
    """Playwright and its Chromium in PREVIEW_TOOLS, root-owned and readable, which the jailed `shoot` imports: the
    preview's own install never supplies the browser that judges it. Skipped once this version's marker is there."""
    marker = PREVIEW_TOOLS / f".playwright-{PLAYWRIGHT}"
    if subprocess.run(["sudo", "test", "-e", str(marker)], capture_output=True).returncode == 0:
        return
    env = ["sudo", "env", f"PATH={NODE_BIN}:/usr/bin:/bin", f"PLAYWRIGHT_BROWSERS_PATH={PREVIEW_TOOLS / 'browsers'}",
           f"npm_config_cache={PREVIEW_TOOLS / '.npm'}"]
    run(["sudo", "install", "-d", "-m", "755", "-o", "root", "-g", "root", str(PREVIEW_TOOLS)])
    run([*env, "npm", "install", "--prefix", str(PREVIEW_TOOLS), "--no-audit", "--no-fund", f"playwright@{PLAYWRIGHT}"])
    run([*env, str(PREVIEW_TOOLS / "node_modules" / ".bin" / "playwright"), "install", "--with-deps", "chromium"])
    run(["sudo", "rm", "-rf", str(PREVIEW_TOOLS / ".npm")])
    run(["sudo", "touch", str(marker)])


def answers(port, attempts=20):
    """Whether something answers HTTP on the port, tried every half second: a box just restarted takes a moment."""
    for attempt in range(attempts):
        try:
            urllib.request.urlopen(f"http://127.0.0.1:{port}/", timeout=2).close()
            return True
        except urllib.error.HTTPError:
            return True
        except OSError:
            if attempt + 1 < attempts:
                time.sleep(0.5)
    return False


def keep():
    """A copy of these steps the Sprite keeps, so the gateway can run `bot` on a fork with nothing uploaded."""
    write(kept(), pathlib.Path(__file__).read_text())
    print(f"keep: {kept()}")


def park():
    """The template's box has no bot token, so it stays stopped until a fork's `bot` step starts it."""
    run(["sprite-env", "services", "stop", "http"])
    print("park: the box is stopped")


# What the gateway hands a fork of the template in this step's environment, so they are written as the Sprite's own
# user: the Sprites file API writes as root, which the box could not read.
BOT_SECRETS = ("BOT_TOKEN",)
SKILLS_UPDATE_TIMEOUT_S = 90  # inside the gateway's 120 s step


def update_skills():
    try:
        updated = subprocess.run(["python3", str(skit_checkout() / "skit" / "skit.py"), "update"], capture_output=True,
                                 text=True, timeout=SKILLS_UPDATE_TIMEOUT_S)
        why = None if updated.returncode == 0 else (updated.stderr.strip() or updated.stdout.strip() or "skit update failed")
    except subprocess.TimeoutExpired:
        why = f"skit update ran past {SKILLS_UPDATE_TIMEOUT_S}s"
    if why is None:
        skills_updated().parent.mkdir(parents=True, exist_ok=True)
        skills_updated().touch()
        return
    skills_updated().unlink(missing_ok=True)
    print(f"bot: the skills stay at the template's until the box updates them: {why.splitlines()[-1]}", file=sys.stderr)


def bot(a):
    """Make a fork of the template this bot: its secrets from the environment, its box's config naming the
    bot's Sprite, URL, and id, and the box started."""
    config_file = agents() / "box" / "config.json"
    config = read_json(config_file)
    if not config:
        raise Failed(f"{config_file} is missing: this Sprite was not forked from the bot template")
    values = {name: os.environ.pop(name, "").strip() for name in BOT_SECRETS}
    for name in RETIRED_SECRETS:
        os.environ.pop(name, None)
    unset = [name for name, value in values.items() if not value or "\n" in value]
    if unset:
        raise Failed(f"{', '.join(unset)} must be one line in this step's environment")
    for name, value in values.items():
        write(private_dir(agents() / "secrets") / name, value + "\n", 0o600)
    work = home() / "work"
    work.mkdir(exist_ok=True)
    config.update({"sprite": a.sprite, "url": a.url, "project": {"name": a.project, "dir": str(work)}})
    write_json(config_file, config)
    no_attribution()
    commit_as(os.environ.get("BOT_GIT_NAME", "").strip(), os.environ.get("BOT_GIT_EMAIL", "").strip())
    update_skills()
    stopped = subprocess.run(["sprite-env", "services", "stop", "http"], capture_output=True, text=True)
    if stopped.returncode != 0 and "not running" not in stopped.stderr + stopped.stdout:
        raise Failed(f"stopping the box: {stopped.stderr.strip() or stopped.stdout.strip()}")
    run(["sprite-env", "services", "start", "http"])
    print(f"bot: {a.project} on {a.sprite}, the box started")


def box_speaks_gateway():
    return (skit_checkout() / "services" / "box" / "src" / "machineauth.ts").is_file()


def gateway():
    """Move a running Sprite's Claude Code onto the gateway's model proxy, in the order that never strands its box: the
    box's code first (an old box crash-loops on a config it cannot parse), then its config, then the shell environment
    without the Claude token, whose file goes, then a restart. Safe to run again."""
    if not box_speaks_gateway():
        run(["python3", str(skit_checkout() / "skit" / "skit.py"), "update"])
        if not box_speaks_gateway():
            raise Failed("the box in this checkout cannot run on the gateway yet: update skit to a commit that has it")
    config_file = agents() / "box" / "config.json"
    config = read_json(config_file)
    if not config:
        raise Failed(f"{config_file} is missing: this Sprite has no box")
    config["modelAuth"] = MODEL_AUTH
    write_json(config_file, config)
    env(config["gateway"])
    stopped = subprocess.run(["sprite-env", "services", "stop", "http"], capture_output=True, text=True)
    if stopped.returncode != 0 and "not running" not in stopped.stderr + stopped.stdout:
        raise Failed(f"stopping the box: {stopped.stderr.strip() or stopped.stdout.strip()}")
    run(["sprite-env", "services", "start", "http"])
    print("gateway: Claude Code reaches its model through the gateway; no Claude token is on this Sprite")


def check(user, parked=False, plain=False):
    """What a live run must show: our Claude configuration only, skit's hooks (none on a plain machine), the tools MCP
    server, the box as the only private service beside previews, and the guest API reachable."""
    problems = []
    if getpass.getuser() != user:
        problems.append(f"runs as {getpass.getuser()}, the SSH entry logs in as {user}")
    settings_file = home() / ".claude" / "settings.json"
    mode = read_json(settings_file).get("permissions", {}).get("defaultMode")
    if mode != PERMISSION_MODE:
        problems.append(f"{settings_file} sets the permission mode {mode}, not {PERMISSION_MODE}")
    if read_json(settings_file).get("attribution") != NO_ATTRIBUTION:
        problems.append(f"{settings_file} lets Claude Code add its co-author line to commits")
    hooked = bool(read_json(settings_file).get("hooks"))
    if plain and hooked:
        problems.append(f"{settings_file} registers hooks on a plain machine")
    elif not plain and not hooked:
        problems.append(f"{settings_file} registers no hooks")
    env_sh = agents() / "env.sh"
    exported = env_sh.read_text(errors="replace") if env_sh.exists() else ""
    if parked and (agents() / "secrets" / "BOT_TOKEN").exists():
        problems.append("the template still has a machine identity")
    for name in RETIRED_SECRETS:
        if (agents() / "secrets" / name).exists() or name in exported:
            problems.append(f"{name} is still on this Sprite")
    if "tools" not in read_json(home() / ".claude.json").get("mcpServers", {}):
        problems.append("the tools MCP server is missing")
    listed = subprocess.run(["sprite-env", "services", "list"], capture_output=True, text=True)
    services = json.loads(listed.stdout).get("services", {}) if listed.returncode == 0 else {}
    if listed.returncode != 0:
        problems.append(f"the guest API does not answer: {listed.stderr.strip()}")
    elif not (services.get("http") or {}).get("process"):
        problems.append("service http (the box) is missing")
    elif not parked and not answers(port := (services["http"].get("endpoint") or {}).get("port")):
        problems.append(f"service http (the box) does not answer on port {port}")
    for service_name, definition in sorted(services.items()):
        jailed = service_name != "http" and is_preview(service_name, definition)
        if service_name != "http" and not jailed:
            problems.append(f"service {service_name} is not ours")
        if definition.get("exposure") != "authenticated" and not jailed:
            problems.append(f"service {service_name} is not private (exposure {definition.get('exposure')})")
    for problem in problems:
        print(f"check: {problem}")
    if problems:
        raise Failed(f"{len(problems)} problems")
    print("check: ok")


def main(argv):
    parser = argparse.ArgumentParser(prog="remote.py")
    steps = parser.add_subparsers(dest="step", required=True)
    steps.add_parser("secret").add_argument("name")
    steps.add_parser("has-secret").add_argument("name")
    p = steps.add_parser("claude")
    p.add_argument("--tools", required=True)
    p.add_argument("--git-name")
    p.add_argument("--git-email")
    p = steps.add_parser("env")
    p.add_argument("--gateway", required=True)
    p.add_argument("--telemetry", required=True)
    steps.add_parser("repos").add_argument("urls", nargs="+")
    p = steps.add_parser("land")
    p.add_argument("--relay", required=True)
    p.add_argument("urls", nargs="+")
    p = steps.add_parser("box")
    for flag in ("sprite", "url", "project", "dir-name", "desk", "tools", "telemetry", "gateway"):
        p.add_argument(f"--{flag}", required=True)
    p.add_argument("--doorbell-port", type=int, required=True)
    p.add_argument("--daily-skills-update", action="store_true")
    p.add_argument("--codex-version")
    steps.add_parser("screen")
    steps.add_parser("preview").add_argument("--remove", action="store_true")
    steps.add_parser("keep")
    steps.add_parser("park")
    steps.add_parser("runtime").add_argument("commit")
    steps.add_parser("gateway")
    p = steps.add_parser("bot")
    for flag in ("sprite", "url", "project"):
        p.add_argument(f"--{flag}", required=True)
    p = steps.add_parser("check")
    p.add_argument("--user", required=True)
    p.add_argument("--parked", action="store_true")
    p.add_argument("--plain", action="store_true", help="a new bot's machine: no hooks until an ability brings them")
    a = parser.parse_args(argv)
    try:
        if a.step == "secret":
            secret(a.name)
        elif a.step == "has-secret":
            has_secret(a.name)
        elif a.step == "claude":
            claude(a.tools, a.git_name, a.git_email)
        elif a.step == "env":
            env(a.gateway)
        elif a.step == "repos":
            repos(a.urls)
        elif a.step == "land":
            land(a.relay, a.urls)
        elif a.step == "box":
            box(a)
        elif a.step == "screen":
            screen()
        elif a.step == "preview":
            preview(a.remove)
        elif a.step == "keep":
            keep()
        elif a.step == "runtime":
            adopt_runtime(a.commit)
        elif a.step == "park":
            park()
        elif a.step == "gateway":
            gateway()
        elif a.step == "bot":
            bot(a)
        else:
            check(a.user, a.parked, a.plain)
    except Failed as e:
        print(f"remote.py {a.step}: {e}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
