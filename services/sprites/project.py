#!/usr/bin/env python3
"""project: create, reach, and destroy the Fly.io Sprite that holds one project (phase 2 of the assistant).

usage: project.py [--org ORG] [--dry-run] new NAME --repo URL [--repo URL ...] --bot-token-file F --oauth-token-file F
                                              [--ssh-key F.pub] [--ref REF] [--workers DOMAIN]
       project.py [--org ORG] [--dry-run] list
       project.py [--org ORG] [--dry-run] console NAME
       project.py [--org ORG] [--dry-run] ssh NAME [--port LOCAL]
       project.py [--org ORG] [--dry-run] destroy NAME [--yes]

`new` refuses while services/phase.json says phase 1, and is safe to run again: it skips what is already in place.
--dry-run prints every command and runs none. Secrets go from the named files to the Sprite on the command's stdin,
never through an argument, a log line, or a file outside ~/.agents/secrets on the Sprite.
"""
import argparse
import json
import pathlib
import re
import shlex
import shutil
import subprocess
import sys

import remote

HERE = pathlib.Path(__file__).resolve().parent
ROOT = HERE.parents[1]
PHASE_FILE = HERE.parent / "phase.json"
PREFIX = "project-"
NAME = re.compile(r"[a-z0-9][a-z0-9-]{0,39}")
REMOTE = "/tmp/sprites-remote.py"
INSTALLER = "/tmp/bot-install.py"
SPRITE_USER = "sprite"
SSHD_PORT = 2222
DOORBELL_PORT = 8080
WORKERS = "xyz030206.workers.dev"
SSH_KEYS = ("id_ed25519.pub", "id_ecdsa.pub", "id_rsa.pub")
SSH_INCLUDE = "Include projects/*.conf"


class Failed(Exception):
    pass


class Shell:
    """Runs each command, the terminal passed through unless its output is captured."""

    dry = False

    def run(self, argv, stdin=None, capture=False):
        stdout = subprocess.PIPE if capture else None
        if stdin is None:
            r = subprocess.run(argv, stdout=stdout, text=True)
        else:
            with open(stdin, "rb") as f:
                r = subprocess.run(argv, stdin=f, stdout=stdout, text=True)
        return r.returncode, r.stdout or ""


class DryRun:
    """Prints each command instead of running it; reads come back empty."""

    dry = True

    def __init__(self, say):
        self.say = say

    def run(self, argv, stdin=None, capture=False):
        self.say("  $ " + shlex.join(argv) + (f" < {shlex.quote(str(stdin))}" if stdin else ""))
        return 0, ""


def sprite_name(name):
    if not NAME.fullmatch(name):
        raise Failed(f"{name!r}: a project name is lowercase letters, digits, and dashes, at most 40")
    return PREFIX + name


def endpoints(workers):
    return {
        "desk": f"wss://chat.{workers}/v1/box/connect",
        "tools": f"https://tools.{workers}/mcp",
        "telemetry": f"https://telemetry.{workers}/otlp/v1/logs",
        "gateway": f"https://gateway.{workers}",
        "relay": f"https://land-relay.{workers}",
    }


def secret_file(flag, path):
    try:
        st = path.stat()
    except OSError:
        raise Failed(f"{flag} {path}: no such file") from None
    if not path.is_file() or st.st_size == 0:
        raise Failed(f"{flag} {path}: not a file holding a value")
    return path


class Projects:
    def __init__(self, runner, org=None, home=None, phase_file=PHASE_FILE, ask=input, say=print, fly="fly"):
        self.runner, self.org, self.phase_file, self.ask, self.say, self.fly_bin = runner, org, phase_file, ask, say, fly
        self.home = pathlib.Path(home or pathlib.Path.home())

    def fly(self, *words, sprite=None):
        argv = [self.fly_bin, "sprites", *words]
        argv += ["-o", self.org] if self.org else []
        argv += ["-s", sprite] if sprite else []
        return argv

    def run(self, step, argv, stdin=None, capture=False):
        code, out = self.runner.run(argv, stdin=stdin, capture=capture)
        if code != 0:
            raise Failed(f"{step} failed (exit {code})")
        return out

    def remote(self, step, sprite, *words, stdin=None):
        argv = self.fly("exec", sprite=sprite) + ["--file", f"{HERE / 'remote.py'}:{REMOTE}"]
        argv += ["--stdin"] if stdin else ["--no-stdin"]
        return self.run(step, [*argv, "--", "python3", REMOTE, *words], stdin=stdin)

    def phase(self):
        phase = json.loads(self.phase_file.read_text()).get("phase")
        if phase not in (1, 2):
            raise Failed(f"{self.phase_file}: phase is {phase!r}, not 1 or 2")
        return phase

    def exists(self, sprite):
        out = self.run("listing Sprites", self.fly("list", "--prefix", PREFIX, "-q"), capture=True)
        return sprite in out.split()

    def url(self, sprite):
        out = self.run("reading the Sprite's URL", self.fly("url", sprite=sprite), capture=True)
        found = re.search(r"https://\S+", out)
        if found:
            return found.group(0)
        if self.runner.dry:
            return f"<the URL of {sprite}>"
        raise Failed(f"`fly sprites url` printed no URL for {sprite}")

    def ssh_key(self, given):
        if given:
            path = pathlib.Path(given).expanduser()
            if not path.is_file():
                raise Failed(f"--ssh-key {path}: no such file")
            return path
        for name in SSH_KEYS:
            path = self.home / ".ssh" / name
            if path.is_file():
                return path
        raise Failed(f"no public key in {self.home / '.ssh'}; name one with --ssh-key")

    def new(self, name, repos, bot_token_file, oauth_token_file, ssh_key=None, ref="main", workers=WORKERS):
        sprite = sprite_name(name)
        for url in repos:
            remote.check_repo_url(url)
        folders = [remote.repo_name(url) for url in repos]
        twice = sorted({f for f in folders if folders.count(f) > 1})
        if twice:
            raise Failed(f"two repositories would clone into {', '.join(twice)}")
        secrets = {
            "BOT_TOKEN": secret_file("--bot-token-file", pathlib.Path(bot_token_file).expanduser()),
            "CLAUDE_CODE_OAUTH_TOKEN": secret_file("--oauth-token-file", pathlib.Path(oauth_token_file).expanduser()),
        }
        key = self.ssh_key(ssh_key)
        if self.phase() == 1:
            if not self.runner.dry:
                raise Failed(f"{self.phase_file} says phase 1, and project Sprites are phase 2: "
                             "flip the phase first (services/README.md)")
            self.say("Phase 1: a real run refuses. What it would run in phase 2:")
        urls = endpoints(workers)

        self.say(f"{sprite}: the Sprite")
        if not self.exists(sprite):
            self.run("creating the Sprite", self.fly("create", "--skip-console", sprite))
        self.run("making the URL private", self.fly("config", "update", "--url-auth", "sprite", sprite=sprite))
        url = self.url(sprite)
        self.say(f"{sprite}: secrets")
        for secret, path in secrets.items():
            self.remote(f"writing {secret}", sprite, "secret", secret, stdin=path)
        self.say(f"{sprite}: Claude Code configuration, skills, and hooks")
        self.remote("replacing Fly's Claude Code configuration", sprite, "claude", "--tools", urls["tools"])
        self.run("installing the skills", self.fly("exec", sprite=sprite) + [
            "--file", f"{ROOT / 'install.py'}:{INSTALLER}", "--no-stdin", "--",
            "python3", INSTALLER, "all", "--agent", "claude", "--ref", ref])
        self.remote("writing the shell environment", sprite, "env", "--gateway", urls["gateway"], "--telemetry", urls["telemetry"])
        self.say(f"{sprite}: repositories")
        self.remote("cloning the repositories", sprite, "repos", *repos)
        self.remote("configuring land work", sprite, "land", "--relay", urls["relay"], *repos)
        self.say(f"{sprite}: services")
        self.remote("installing sshd", sprite, "sshd", "--port", str(SSHD_PORT), stdin=key)
        self.remote("installing the box", sprite, "box", "--sprite", sprite, "--url", url, "--project", name,
                    "--dir-name", folders[0], "--desk", urls["desk"], "--tools", urls["tools"],
                    "--telemetry", urls["telemetry"], "--gateway", urls["gateway"], "--doorbell-port", str(DOORBELL_PORT))
        self.remote("checking the Sprite", sprite, "check", "--user", SPRITE_USER)
        host = self.write_ssh_entry(name, key)
        if not self.runner.dry:
            self.say(f"{sprite}: ready. `project console {name}` for a shell; VS Code Remote-SSH connects to {host}.")

    def list(self):
        self.run("listing Sprites", self.fly("list", "--prefix", PREFIX))

    def console(self, name):
        self.run("the console", self.fly("console", sprite=sprite_name(name)))

    def ssh(self, name, port=None, ssh_key=None):
        sprite = sprite_name(name)
        if port:
            self.say(f"Forwarding localhost:{port} to {sprite}'s sshd until interrupted.")
            self.run("the proxy", self.fly("proxy", f"{port}:{SSHD_PORT}", sprite=sprite))
            return
        host = self.write_ssh_entry(name, self.ssh_key(ssh_key))
        self.run("ssh", ["ssh", host])

    def destroy(self, name, yes=False):
        sprite = sprite_name(name)
        if not yes and self.ask(f"Destroy {sprite} and everything on it? Type {name} to confirm: ").strip() != name:
            raise Failed("not confirmed; nothing destroyed")
        self.run("destroying the Sprite", self.fly("destroy", "--yes", sprite=sprite))
        self.remove_ssh_entry(name)
        self.say(f"{sprite}: destroyed")

    def ssh_dir(self):
        return self.home / ".ssh" / "projects"

    def write_ssh_entry(self, name, key):
        """One Host per project in ~/.ssh/projects/, included from ~/.ssh/config, so VS Code Remote-SSH lists it."""
        sprite = sprite_name(name)
        folder = self.ssh_dir()
        proxy = shlex.join(self.fly("proxy", "-W", f":{SSHD_PORT}", sprite=sprite))
        lines = [f"Host {sprite}", f"  HostName {sprite}", f"  User {SPRITE_USER}", f"  ProxyCommand {proxy}",
                 f"  UserKnownHostsFile {folder / (name + '.known_hosts')}", "  StrictHostKeyChecking accept-new",
                 "  ServerAliveInterval 30"]
        private = key.with_suffix("") if key.suffix == ".pub" else None
        if private and private.is_file():
            lines += [f"  IdentityFile {private}", "  IdentitiesOnly yes"]
        if self.runner.dry:
            self.say(f"  write {folder / (name + '.conf')} and include it from {self.home / '.ssh' / 'config'}")
            return sprite
        folder.mkdir(parents=True, exist_ok=True)
        (self.home / ".ssh").chmod(0o700)
        remote.write(folder / f"{name}.conf", "\n".join(lines) + "\n", 0o600)
        config = self.home / ".ssh" / "config"
        text = config.read_text() if config.exists() else ""
        if SSH_INCLUDE not in text.splitlines():
            remote.write(config, f"{SSH_INCLUDE}\n" + ("\n" + text if text else ""), 0o600)
        return sprite

    def remove_ssh_entry(self, name):
        if self.runner.dry:
            self.say(f"  remove {self.ssh_dir() / (name + '.conf')}")
            return
        for suffix in (".conf", ".known_hosts"):
            (self.ssh_dir() / f"{name}{suffix}").unlink(missing_ok=True)


def parser():
    p = argparse.ArgumentParser(prog="project", description=__doc__.splitlines()[0])
    p.add_argument("--org", help="the Fly.io organization; fly's default when omitted")
    p.add_argument("--dry-run", action="store_true", help="print every command, run none")
    sub = p.add_subparsers(dest="command", required=True)
    new = sub.add_parser("new", help="create and provision a project's Sprite (phase 2)")
    new.add_argument("name")
    new.add_argument("--repo", action="append", required=True, help="a repository to clone (repeatable); the first is "
                     "where sessions run")
    new.add_argument("--bot-token-file", required=True, help="the file holding the Sprite's bot token")
    new.add_argument("--oauth-token-file", required=True, help="the file holding CLAUDE_CODE_OAUTH_TOKEN "
                     "(`claude setup-token`)")
    new.add_argument("--ssh-key", help="the public key SSH logs in with; the first of ~/.ssh/id_*.pub when omitted")
    new.add_argument("--ref", default="main", help="the branch of this repository to install (default main)")
    new.add_argument("--workers", default=WORKERS, help=f"the workers.dev subdomain of the services (default {WORKERS})")
    sub.add_parser("list", help="the project Sprites")
    sub.add_parser("console", help="a shell on a project's Sprite").add_argument("name")
    ssh = sub.add_parser("ssh", help="SSH into a project's Sprite, writing its entry for VS Code Remote-SSH")
    ssh.add_argument("name")
    ssh.add_argument("--port", type=int, help="instead, forward this local port to the Sprite's sshd, for SSHFS")
    ssh.add_argument("--ssh-key")
    destroy = sub.add_parser("destroy", help="destroy a project's Sprite, after confirmation")
    destroy.add_argument("name")
    destroy.add_argument("--yes", action="store_true", help="skip the confirmation")
    return p


def main(argv=None, runner=None, **kw):
    a = parser().parse_args(argv)
    say = kw.pop("say", print)
    runner = runner or (DryRun(say) if a.dry_run else Shell())
    projects = Projects(runner, org=a.org, say=say, fly=kw.pop("fly", None) or shutil.which("fly") or "fly", **kw)
    try:
        if a.command == "new":
            projects.new(a.name, a.repo, a.bot_token_file, a.oauth_token_file, a.ssh_key, a.ref, a.workers)
        elif a.command == "list":
            projects.list()
        elif a.command == "console":
            projects.console(a.name)
        elif a.command == "ssh":
            projects.ssh(a.name, a.port, a.ssh_key)
        else:
            projects.destroy(a.name, a.yes)
    except (Failed, remote.Failed) as e:
        print(f"project {a.command}: {e}", file=sys.stderr)
        return 1
    except (EOFError, KeyboardInterrupt):
        print(f"project {a.command}: stopped", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
