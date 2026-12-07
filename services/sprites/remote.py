#!/usr/bin/env python3
"""The provisioning steps that run on a project Sprite, each idempotent. project.py uploads this file and runs one step
per `fly sprites exec`; it needs only the Sprite's own python3.

usage: remote.py secret NAME < value
       remote.py claude --tools URL
       remote.py env --gateway URL --telemetry URL
       remote.py repos URL [URL ...]
       remote.py land --relay URL URL [URL ...]
       remote.py sshd --port PORT < public key
       remote.py box --sprite NAME --url URL --project NAME --dir-name NAME --desk URL --tools URL --telemetry URL
                     --gateway URL --doorbell-port PORT
       remote.py check --user NAME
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
import tempfile
import urllib.parse

SECRETS = ("BOT_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN")
FLY_BACKUP = ".claude.fly"
MANAGED_SETTINGS = pathlib.Path("/etc/claude-code/managed-settings.json")
PROFILE_LINE = '[ -f "$HOME/.agents/env.sh" ] && . "$HOME/.agents/env.sh"'
KEY_TYPES = ("ssh-", "ecdsa-", "sk-")
HOLD = {"graceS": 60, "processGraceS": 21600}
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


def claude(tools):
    """Move Fly's preinstalled Claude Code configuration aside once, then keep ours: no bypassPermissions, the tools MCP
    server with the bot token read from the environment. Settings are merged, so skit's hooks survive a rerun."""
    marker = agents() / "sprites" / "claude-replaced"
    config, state_file = home() / ".claude", home() / ".claude.json"
    if not marker.exists():
        if config.exists() or state_file.exists():
            backup = unique(home() / FLY_BACKUP)
            backup.mkdir()
            if config.exists():
                shutil.move(str(config), str(backup / ".claude"))
            if state_file.exists():
                shutil.copy2(state_file, backup / ".claude.json")
            print(f"claude: Fly's configuration moved to {backup}")
        write(marker, "")
    config.mkdir(exist_ok=True)
    settings = read_json(config / "settings.json")
    settings.pop("permissionMode", None)
    settings.setdefault("permissions", {})["defaultMode"] = "default"
    write_json(config / "settings.json", settings)
    state = read_json(state_file)
    state.pop("bypassPermissionsModeAccepted", None)
    state["mcpServers"] = {"tools": {"type": "http", "url": tools, "headers": {"Authorization": "Bearer ${BOT_TOKEN}"}}}
    write_json(state_file, state, 0o600)
    print("claude: settings and the tools MCP server written")


def env(gateway, telemetry):
    """Every shell, and the box, gets the secrets from their files at start: they are never written into a script."""
    secrets = agents() / "secrets"
    lines = ["# Written by services/sprites. Secrets are read from their files, never written here."]
    lines += [f'export {name}="$(cat {shlex.quote(str(secrets / name))})"' for name in SECRETS]
    lines += [
        f"export BOT_GATEWAY_URL={shlex.quote(gateway)}",
        "export CLAUDE_CODE_ENABLE_TELEMETRY=1 OTEL_LOGS_EXPORTER=otlp OTEL_METRICS_EXPORTER=none",
        f"export OTEL_EXPORTER_OTLP_LOGS_PROTOCOL=http/json OTEL_EXPORTER_OTLP_LOGS_ENDPOINT={shlex.quote(telemetry)}",
        'export OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer $BOT_TOKEN" OTEL_LOGS_EXPORT_INTERVAL=10000',
        f'export PATH="{home() / ".local" / "bin"}:$PATH"',
    ]
    write(agents() / "env.sh", "\n".join(lines) + "\n")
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


def service(name, cmd, args=(), http_port=None, reads=(), revision=""):
    """Create a Sprite service, or replace one whose definition differs. An identical one keeps running, restarted when
    a file in `reads` or the `revision` of the code it runs changed since it last started. Their fingerprint is
    recorded only once the service started on them, so a restart that failed is done by the next run."""
    stamp = agents() / "sprites" / f"{name}.started-with"
    started_with = fingerprint(reads, revision) + "\n"
    got = subprocess.run(["sprite-env", "services", "get", name], capture_output=True, text=True)
    if got.returncode == 0:
        have = json.loads(got.stdout)
        if (have.get("cmd"), have.get("args") or [], have.get("http_port")) == (cmd, list(args), http_port):
            reload = not stamp.exists() or stamp.read_text() != started_with
            if reload:
                run(["sprite-env", "services", "restart", name])
            write(stamp, started_with, 0o600)
            print(f"service {name}: {'restarted' if reload else 'unchanged'}")
            return
        run(["sprite-env", "services", "delete", name])
    argv = ["sprite-env", "services", "create", name, "--cmd", cmd]
    argv += ["--args", ",".join(args)] if args else []
    argv += ["--http-port", str(http_port)] if http_port else []
    run([*argv, "--no-stream"])
    write(stamp, started_with, 0o600)
    print(f"service {name}: created")


def sshd_binary():
    found = shutil.which("sshd")
    if found:
        return found
    root = [] if os.geteuid() == 0 else ["sudo", "-n"]
    apt = [*root, "env", "DEBIAN_FRONTEND=noninteractive", "apt-get"]
    run([*apt, "update", "-qq"])
    run([*apt, "install", "-y", "-qq", "openssh-server"])
    found = shutil.which("sshd", path=os.pathsep.join([os.environ.get("PATH", ""), "/usr/sbin", "/usr/local/sbin"]))
    if not found:
        raise Failed("openssh-server installed no sshd")
    return found


def sshd(port):
    """An unprivileged sshd on `port`, with its own host key, for this user's public key only: no root needed, and
    `fly sprites proxy -W :<port>` reaches it."""
    key = sys.stdin.read().strip()
    if "\n" in key or not key.startswith(KEY_TYPES):
        raise Failed("the SSH key file must hold one public key")
    binary = sshd_binary()
    folder = private_dir(agents() / "sshd")
    host_key = folder / "host_ed25519"
    if not host_key.exists():
        run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", str(host_key)])
    authorized = private_dir(home() / ".ssh") / "authorized_keys"
    present = authorized.read_text() if authorized.exists() else ""
    if key not in present.splitlines():
        write(authorized, present + ("" if not present or present.endswith("\n") else "\n") + key + "\n", 0o600)
    config = folder / "sshd_config"
    write(config, "\n".join([
        f"Port {port}",
        f"HostKey {host_key}",
        f"PidFile {folder / 'sshd.pid'}",
        f"AuthorizedKeysFile {authorized}",
        f"AllowUsers {getpass.getuser()}",
        "PubkeyAuthentication yes",
        "PasswordAuthentication no",
        "KbdInteractiveAuthentication no",
        "UsePAM no",
        "PermitRootLogin no",
        "AllowTcpForwarding yes",
        "Subsystem sftp internal-sftp",
    ]) + "\n")
    service("sshd", binary, ["-D", "-e", "-f", str(config)], reads=[config, host_key])


def box(a):
    checkout = skit_checkout()
    main = checkout / "services" / "box" / "src" / "main.ts"
    if not main.exists():
        raise Failed(f"{main} is missing: the checkout has no box; pick a ref that has it with --ref")
    node = shutil.which("node")
    if not node:
        raise Failed("node is not on PATH")
    folder = private_dir(agents() / "box")
    project_dir = home() / a.dir_name
    write_json(folder / "config.json", {
        "sprite": a.sprite,
        "url": a.url,
        "project": {"name": a.project, "dir": str(project_dir)},
        "desk": a.desk,
        "tools": a.tools,
        "telemetry": a.telemetry,
        "gateway": a.gateway,
        "claude": shutil.which("claude") or "claude",
        "modelAuth": {"kind": "subscription"},
        "hold": {**HOLD, "doorbellPort": a.doorbell_port},
    })
    wrapper = folder / "run"
    write(wrapper, "\n".join([
        "#!/bin/sh",
        f"export HOME={shlex.quote(str(home()))}",
        f". {shlex.quote(str(agents() / 'env.sh'))}",
        f"cd {shlex.quote(str(project_dir))}",
        f"exec {shlex.quote(node)} {shlex.quote(str(main))} run",
    ]) + "\n", 0o700)
    reads = [folder / "config.json", wrapper, agents() / "env.sh", runner_json(), *(agents() / "secrets" / n for n in SECRETS)]
    commit = run(["git", "-C", str(checkout), "rev-parse", "HEAD"]).strip()
    service("box", str(wrapper), http_port=a.doorbell_port, reads=reads, revision=commit)


def check(user):
    """What a live run must show: our Claude configuration only, skit's hooks, the tools MCP server, both services."""
    problems = []
    if getpass.getuser() != user:
        problems.append(f"runs as {getpass.getuser()}, the SSH entry logs in as {user}")
    settings_file = home() / ".claude" / "settings.json"
    for path in (settings_file, home() / ".claude.json", MANAGED_SETTINGS):
        if path.exists() and "bypassPermissions" in path.read_text():
            problems.append(f"{path} still sets bypassPermissions")
    if not read_json(settings_file).get("hooks"):
        problems.append(f"{settings_file} registers no hooks")
    if "tools" not in read_json(home() / ".claude.json").get("mcpServers", {}):
        problems.append("the tools MCP server is missing")
    skills, ours = home() / ".claude" / "skills", agents() / "skills"
    for entry in sorted(skills.iterdir()) if skills.is_dir() else []:
        target = pathlib.Path(os.path.normpath(entry.parent / os.readlink(entry))) if entry.is_symlink() else entry
        if ours not in target.parents:
            problems.append(f"{entry} is not one of ours")
    for name in ("sshd", "box"):
        if subprocess.run(["sprite-env", "services", "get", name], capture_output=True).returncode != 0:
            problems.append(f"service {name} is missing")
    for problem in problems:
        print(f"check: {problem}")
    if problems:
        raise Failed(f"{len(problems)} problems")
    print("check: ok")


def main(argv):
    parser = argparse.ArgumentParser(prog="remote.py")
    steps = parser.add_subparsers(dest="step", required=True)
    steps.add_parser("secret").add_argument("name")
    steps.add_parser("claude").add_argument("--tools", required=True)
    p = steps.add_parser("env")
    p.add_argument("--gateway", required=True)
    p.add_argument("--telemetry", required=True)
    steps.add_parser("repos").add_argument("urls", nargs="+")
    p = steps.add_parser("land")
    p.add_argument("--relay", required=True)
    p.add_argument("urls", nargs="+")
    steps.add_parser("sshd").add_argument("--port", type=int, required=True)
    p = steps.add_parser("box")
    for flag in ("sprite", "url", "project", "dir-name", "desk", "tools", "telemetry", "gateway"):
        p.add_argument(f"--{flag}", required=True)
    p.add_argument("--doorbell-port", type=int, required=True)
    steps.add_parser("check").add_argument("--user", required=True)
    a = parser.parse_args(argv)
    try:
        if a.step == "secret":
            secret(a.name)
        elif a.step == "claude":
            claude(a.tools)
        elif a.step == "env":
            env(a.gateway, a.telemetry)
        elif a.step == "repos":
            repos(a.urls)
        elif a.step == "land":
            land(a.relay, a.urls)
        elif a.step == "sshd":
            sshd(a.port)
        elif a.step == "box":
            box(a)
        else:
            check(a.user)
    except Failed as e:
        print(f"remote.py {a.step}: {e}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
