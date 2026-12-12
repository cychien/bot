#!/usr/bin/env python3
"""project: create, reach, and destroy the Sprite that holds one project (phase 2 of the assistant), on Sprites 2.

usage: project.py [--org ORG] [--dry-run] new NAME --repo URL [--repo URL ...] --bot-token-file F --oauth-token-file F
                                              [--ref REF] [--workers DOMAIN]
       project.py [--org ORG] [--dry-run] list
       project.py [--org ORG] [--dry-run] ssh NAME [--port LOCAL[:REMOTE]]
       project.py [--org ORG] [--dry-run] destroy NAME [--yes]

`new` runs in either phase and is safe to run again: it skips what is already in place. In phase 1 it leaves the land
work with the laptop's runner. --dry-run prints every command and runs none. Secrets go from the named files to the
Sprite on the command's stdin, never through an argument, a log line, or a file outside ~/.agents/secrets on the Sprite.
"""
import argparse
import json
import pathlib
import re
import shlex
import subprocess
import sys

import remote
import sprites2

HERE = pathlib.Path(__file__).resolve().parent
ROOT = HERE.parents[1]
PHASE_FILE = HERE.parent / "phase.json"
PREFIX = "project-"
NAME = re.compile(r"[a-z0-9](?:-?[a-z0-9])*")
REMOTE = "/tmp/sprites-remote.py"
INSTALLER = "/tmp/bot-install.py"
SPRITE_USER = "sprite"
DOORBELL_PORT = 8080
# Longer than the box's hold grace (remote.HOLD), so its link hangs up before the Sprite suspends with it open.
IDLE = {"auto_idle": "suspend", "idle_timeout_ms": 300_000}
WORKERS = "xyz030206.workers.dev"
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


def sprite_name(name, org):
    """The project's Sprite, whose `http` URL must fit one host label."""
    sprite = PREFIX + name
    if not NAME.fullmatch(name) or len(f"http--{sprites2.guest_user(sprite, org)}") > sprites2.LABEL_MAX:
        most = sprites2.LABEL_MAX - len(f"http--{sprites2.guest_user(PREFIX, org)}")
        raise Failed(f"{name!r}: a project name is lowercase letters, digits, and single dashes, at most {most} in {org}")
    return sprite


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


def not_private(sprite):
    """The services whose URL is not shown private: `http` from the Sprite's own setting (missing counts as not
    private), then every other service's but a preview's, which the guest's `check` proves runs jailed."""
    settings = sprite.get("url_settings") or {}
    found = [] if settings.get("auth") == "sprite" else ["http"]
    return found + sorted(n for n, s in (settings.get("services") or {}).items()
                          if s.get("auth") != "sprite" and not remote.PREVIEW_SERVICE.fullmatch(n))


class Projects:
    def __init__(self, runner, org, home=None, phase_file=PHASE_FILE, ask=input, say=print):
        self.runner, self.org, self.phase_file, self.ask, self.say = runner, org, phase_file, ask, say
        self.sprites = sprites2.Sprites(runner, org)
        self.home = pathlib.Path(home or pathlib.Path.home())

    def remote(self, step, sprite, *words, stdin=None):
        self.sprites.guest(step, sprite, ["python3", "-I", REMOTE, *words], stdin=stdin)

    def phase(self):
        phase = json.loads(self.phase_file.read_text()).get("phase")
        if phase not in (1, 2):
            raise Failed(f"{self.phase_file}: phase is {phase!r}, not 1 or 2")
        return phase

    def ensure_sprite(self, sprite):
        """Create the Sprite unless it exists, suspending after 5 idle minutes, and require every URL of it private."""
        idle = json.dumps({"config": IDLE}, separators=(",", ":"))
        found = self.sprites.get(sprite)
        if found is None:
            self.sprites.control("creating the Sprite", "sprite", "create", sprite, "--input-json", idle)
            found = self.sprites.get(sprite)
        elif any((found.get("config") or {}).get(k) != v for k, v in IDLE.items()):
            self.sprites.control("setting the idle policy", "sprite", "update", sprite, "--input-json", idle)
            self.say(f"{sprite}: the idle policy applies from its next cold start")
        if found is None:
            if self.runner.dry:
                return
            raise Failed(f"{sprite} is not there after its create")
        public = not_private(found)
        if public:
            raise Failed(f"{sprite} has URLs not shown private ({', '.join(public)}); make them private first, as in "
                         f"`ssh {self.org}@{sprites2.HOST} sprite update {sprite} --private`")

    def new(self, name, repos, bot_token_file, oauth_token_file, ref="main", workers=WORKERS, sprite_token_file=None):
        sprite = sprite_name(name, self.org)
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
        if sprite_token_file:
            secrets["SPRITE_TOKEN"] = secret_file("--sprite-token-file", pathlib.Path(sprite_token_file).expanduser())
        phase = self.phase()
        urls = endpoints(workers)

        self.say(f"{sprite}: the Sprite")
        self.ensure_sprite(sprite)
        self.sprites.upload("uploading the provisioning steps", sprite, HERE / "remote.py", REMOTE)
        self.say(f"{sprite}: secrets")
        for secret, path in secrets.items():
            self.remote(f"writing {secret}", sprite, "secret", secret, stdin=path)
        self.say(f"{sprite}: Claude Code configuration, skills, and hooks")
        self.remote("replacing the image's Claude Code configuration", sprite, "claude", "--tools", urls["tools"])
        self.sprites.upload("uploading the installer", sprite, ROOT / "install.py", INSTALLER)
        self.sprites.guest("installing the skills", sprite, ["python3", "-I", INSTALLER, "all", "--agent", "claude", "--ref", ref])
        self.remote("writing the shell environment", sprite, "env", "--gateway", urls["gateway"], "--telemetry", urls["telemetry"])
        self.say(f"{sprite}: repositories")
        self.remote("cloning the repositories", sprite, "repos", *repos)
        if phase == 2:
            self.remote("configuring land work", sprite, "land", "--relay", urls["relay"], *repos)
        else:
            self.say(f"{sprite}: phase 1, so the laptop's land runner keeps the land work; run `new` again after the flip")
        self.say(f"{sprite}: the box")
        self.remote("installing the box", sprite, "box", "--sprite", sprite,
                    "--url", sprites2.service_url(sprite, "http", self.org), "--project", name,
                    "--dir-name", folders[0], "--desk", urls["desk"], "--tools", urls["tools"],
                    "--telemetry", urls["telemetry"], "--gateway", urls["gateway"], "--doorbell-port", str(DOORBELL_PORT))
        self.remote("preparing previews", sprite, "preview")
        self.remote("checking the Sprite", sprite, "check", "--user", SPRITE_USER)
        host = self.write_ssh_entry(name)
        if not self.runner.dry:
            self.say(f"{sprite}: ready. `ssh {host}` for a shell; Claude Desktop's SSH session connects to {host}.")

    def list(self):
        found = self.sprites.control("listing Sprites", "sprite", "list")
        for sprite in found[-1].get("data", []) if found else []:
            if sprite.get("name", "").startswith(PREFIX):
                self.say(f"{sprite['name']}  {sprite.get('status', '')}")

    def ssh(self, name, port=None):
        sprite = sprite_name(name, self.org)
        host = self.write_ssh_entry(name)
        if port:
            local, _, there = port.partition(":")
            self.say(f"Forwarding localhost:{local} to {sprite}'s 127.0.0.1:{there or local} until interrupted.")
            argv = ["ssh", "-N", "-L", f"{local}:127.0.0.1:{there or local}", host]
        else:
            argv = ["ssh", host]
        code, _ = self.runner.run(argv)
        if code != 0:
            raise Failed(f"ssh exited {code}")

    def destroy(self, name, yes=False):
        sprite = sprite_name(name, self.org)
        if not yes and self.ask(f"Destroy {sprite} and everything on it? Type {name} to confirm: ").strip() != name:
            raise Failed("not confirmed; nothing destroyed")
        self.sprites.control("destroying the Sprite", "sprite", "delete", sprite)
        self.remove_ssh_entry(name)
        self.say(f"{sprite}: destroyed")

    def ssh_dir(self):
        return self.home / ".ssh" / "projects"

    def write_ssh_entry(self, name):
        """One Host per project in ~/.ssh/projects/, included from ~/.ssh/config, so Claude Desktop lists it."""
        sprite = sprite_name(name, self.org)
        folder = self.ssh_dir()
        lines = [f"Host {sprite}", f"  HostName {sprites2.HOST}", f"  User {sprites2.guest_user(sprite, self.org)}",
                 "  RequestTTY auto", "  ServerAliveInterval 30"]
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
        (self.ssh_dir() / f"{name}.conf").unlink(missing_ok=True)


def parser():
    p = argparse.ArgumentParser(prog="project", description=__doc__.splitlines()[0])
    p.add_argument("--org", help="the Sprites organization (default: services/sprites/sprites.json)")
    p.add_argument("--dry-run", action="store_true", help="print every command, run none")
    sub = p.add_subparsers(dest="command", required=True)
    new = sub.add_parser("new", help="create and provision a project's Sprite")
    new.add_argument("name")
    new.add_argument("--repo", action="append", required=True, help="a repository to clone (repeatable); the first is "
                     "where sessions run")
    new.add_argument("--bot-token-file", required=True, help="the file holding the Sprite's bot token")
    new.add_argument("--oauth-token-file", required=True, help="the file holding CLAUDE_CODE_OAUTH_TOKEN "
                     "(`claude setup-token`)")
    new.add_argument("--sprite-token-file", help="the file holding a token limited to this Sprite, with which its "
                     "previews make themselves public (once; a rerun without it keeps the one written)")
    new.add_argument("--ref", default="main", help="the branch of this repository to install (default main)")
    new.add_argument("--workers", default=WORKERS, help=f"the workers.dev subdomain of the services (default {WORKERS})")
    sub.add_parser("list", help="the project Sprites")
    ssh = sub.add_parser("ssh", help="a shell on a project's Sprite, writing its SSH entry for Claude Desktop")
    ssh.add_argument("name")
    ssh.add_argument("--port", help="instead, forward LOCAL[:REMOTE] to the Sprite's 127.0.0.1 until interrupted")
    destroy = sub.add_parser("destroy", help="delete a project's Sprite, after confirmation")
    destroy.add_argument("name")
    destroy.add_argument("--yes", action="store_true", help="skip the confirmation")
    return p


def main(argv=None, runner=None, **kw):
    a = parser().parse_args(argv)
    say = kw.pop("say", lambda line: print(line, flush=True))
    runner = runner or (DryRun(say) if a.dry_run else Shell())
    try:
        projects = Projects(runner, a.org or sprites2.default_org(), say=say, **kw)
        if a.command == "new":
            projects.new(a.name, a.repo, a.bot_token_file, a.oauth_token_file, a.ref, a.workers, a.sprite_token_file)
        elif a.command == "list":
            projects.list()
        elif a.command == "ssh":
            projects.ssh(a.name, a.port)
        else:
            projects.destroy(a.name, a.yes)
    except (Failed, remote.Failed, sprites2.Failed) as e:
        print(f"project {a.command}: {e}", file=sys.stderr)
        return 1
    except (EOFError, KeyboardInterrupt):
        print(f"project {a.command}: stopped", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
