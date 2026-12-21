#!/usr/bin/env python3
"""project: create, reach, and destroy the Sprite that holds one project, on Sprites 2.

usage: project.py [--org ORG] [--dry-run] new NAME --repo URL [--repo URL ...] [--bot-token-file F]
                                              [--ref REF] [--workers DOMAIN]
       project.py [--org ORG] [--dry-run] exists NAME
       project.py [--org ORG] [--dry-run] list
       project.py [--org ORG] [--dry-run] ssh NAME [--port LOCAL[:REMOTE]]
       project.py [--org ORG] [--dry-run] destroy NAME [--yes]
       project.py [--org ORG] [--dry-run] scan SPRITE --needles FILE

`new` is safe to run again: it skips what is already in place and brings the skills to the newest commit of the ref.
A Sprite with no bot token gets one the gateway issues to this machine; no model credential ever reaches it, because
Claude Code signs in through the gateway's model proxy. --dry-run prints every command and runs none. Secrets go to the Sprite on the command's stdin, never through an
argument, a log line, or a file outside ~/.agents/secrets on the Sprite. `scan` runs secretscan.py on any Sprite of the
organization (a bot's or a project's, by its full name) and exits 4 when it finds one of the needles' values there.
"""
import argparse
import configparser
import json
import pathlib
import re
import shlex
import subprocess
import sys
import urllib.error
import urllib.request

import remote
import secretscan
import sprites2

HERE = pathlib.Path(__file__).resolve().parent
ROOT = HERE.parents[1]
GATEWAY_CONFIG = pathlib.Path(".agents") / "gateway" / "config.json"
SKIT_UPDATE = 'exec python3 "$HOME/.agents/skit/source/skit/skit.py" update'
PREFIX = "project-"
NAME = re.compile(r"[a-z0-9](?:-?[a-z0-9])*")
REMOTE = "/tmp/sprites-remote.py"
INSTALLER = "/tmp/bot-install.py"
SPRITE_USER = "sprite"
DOORBELL_PORT = 8080
# Longer than the box's hold grace (remote.HOLD), so its link hangs up before the Sprite suspends with it open.
IDLE = {"auto_idle": "suspend", "idle_timeout_ms": 300_000}
WORKERS = "xyz030206.workers.dev"
# The owner's domain: the client's Desk and the gateway live there; tools, telemetry, and the relay keep workers.dev.
DOMAIN = "hirebucky.com"
SSH_INCLUDE = "Include projects/*.conf"
ABSENT = 3
FOUND = 4


class Failed(Exception):
    pass


class Value:
    """A secret held in memory on its way to a command's stdin; it never prints."""

    def __init__(self, label, text):
        self.label, self.text = label, text

    def __repr__(self):
        return self.label


class Shell:
    """Runs each command, the terminal passed through unless its output is captured."""

    dry = False

    def run(self, argv, stdin=None, capture=False):
        stdout = subprocess.PIPE if capture else None
        if stdin is None:
            r = subprocess.run(argv, stdout=stdout, text=True)
        elif isinstance(stdin, Value):
            r = subprocess.run(argv, input=stdin.text, stdout=stdout, text=True)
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
        self.say("  $ " + shlex.join(argv) + (f" < {stdin!r}" if isinstance(stdin, Value) else f" < {shlex.quote(str(stdin))}" if stdin else ""))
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
        "desk": f"wss://app.{DOMAIN}/v1/box/connect",
        "tools": f"https://tools.{workers}/mcp",
        "telemetry": f"https://telemetry.{workers}/otlp/v1/logs",
        "gateway": f"https://gateway.{DOMAIN}",
        "relay": f"https://land-relay.{workers}",
    }


def dev_endpoints():
    """The dev stack's (scripts/dev/stack.mjs): its Workers run on the owner's machine, behind the bucky-dev tunnel."""
    return {
        "desk": f"wss://dev-app.{DOMAIN}/v1/box/connect",
        "tools": f"https://dev-tools.{DOMAIN}/mcp",
        "telemetry": f"https://dev-telemetry.{DOMAIN}/otlp/v1/logs",
        "gateway": f"https://dev-gateway.{DOMAIN}",
        "relay": f"https://land-relay.{WORKERS}",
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


def issue_from_gateway(home):
    """The `issue` of Projects: a project Sprite's bot token from the gateway this machine is connected to."""
    def issue(sprite):
        try:
            saved = json.loads((home / GATEWAY_CONFIG).read_text())
            url, token = saved["url"].rstrip("/"), saved["token"]
        except (OSError, ValueError, KeyError, AttributeError):
            raise Failed(f"this machine is not connected to the gateway ({home / GATEWAY_CONFIG}); connect it with "
                         "`guard.py gateway connect`, or pass --bot-token-file") from None
        request = urllib.request.Request(f"{url}/v1/sprites/token", data=json.dumps({"sprite": sprite}).encode(),
                                         headers={"authorization": f"Bearer {token}", "content-type": "application/json"})
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                return json.loads(response.read())["token"]
        except urllib.error.HTTPError as e:
            answer = json.loads(e.read() or b"{}")
            if answer.get("error") == "exists":
                raise Failed(f"{sprite} has a bot token on the gateway but the Sprite holds none; revoke {sprite} on "
                             f"{url}/admin and run this again") from None
            raise Failed(f"the gateway did not issue {sprite}'s bot token: {e.code} {answer.get('message', '')}".rstrip()) from None
        except (urllib.error.URLError, OSError, ValueError, KeyError) as e:
            raise Failed(f"the gateway did not issue {sprite}'s bot token: {e}") from None
    return issue


class Projects:
    def __init__(self, runner, org, home=None, issue=None, ask=input, say=print):
        self.runner, self.org, self.ask, self.say = runner, org, ask, say
        self.sprites = sprites2.Sprites(runner, org)
        self.home = pathlib.Path(home or pathlib.Path.home())
        self.issue = issue or issue_from_gateway(self.home)

    def owner_identity(self):
        """The owner's git name and email from their own ~/.gitconfig, so the project Sprite's commits are theirs."""
        parser = configparser.ConfigParser(strict=False, interpolation=None)
        try:
            parser.read(self.home / ".gitconfig")
        except configparser.Error:
            return []
        name, email = (parser.get("user", key, fallback="").strip().strip('"') for key in ("name", "email"))
        return ["--git-name", name, "--git-email", email] if name and email else []

    def remote(self, step, sprite, *words, stdin=None):
        self.sprites.guest(step, sprite, ["python3", "-I", REMOTE, *words], stdin=stdin)

    def bot_token(self, sprite):
        """The Sprite's bot token on its way in, or None when the Sprite already holds one."""
        held = self.sprites.guest_output("reading whether the Sprite holds a bot token", sprite,
                                         ["python3", "-I", REMOTE, "has-secret", "BOT_TOKEN"])
        if held.strip() == "yes":
            self.say(f"{sprite}: keeps its bot token")
            return None
        if self.runner.dry:
            return Value("<the bot token the gateway issues>", "")
        self.say(f"{sprite}: a bot token from the gateway")
        return Value("<the bot token the gateway issued>", self.issue(sprite))

    def private_sprite(self, sprite):
        found = self.sprites.get(sprite)
        if found is None:
            return None
        public = not_private(found)
        if public:
            raise Failed(f"{sprite} has URLs not shown private ({', '.join(public)}); make them private first, as in "
                         f"`ssh {self.org}@{sprites2.HOST} sprite update {sprite} --private`")
        return found

    def ensure_sprite(self, sprite, *, config):
        found = self.private_sprite(sprite)
        current = (found or {}).get("config") or {}
        changes = {k: v for k, v in config.items() if current.get(k) != v}
        if not changes:
            return
        action = "create" if found is None else "update"
        request = json.dumps({"config": changes}, separators=(",", ":"))
        self.sprites.control(f"applying the Sprite settings to {sprite}", "sprite", action, sprite, "--input-json", request)
        applied = self.private_sprite(sprite)
        if self.runner.dry:
            return
        if applied is None:
            raise Failed(f"{sprite} is not there after its {action}")
        actual = applied.get("config") or {}
        missing = [k for k, v in config.items() if actual.get(k) != v]
        if missing:
            raise Failed(f"{sprite} did not keep the requested settings ({', '.join(missing)})")
        if action == "update":
            self.say(f"{sprite}: the updated settings apply from its next cold start")

    def new(self, name, repos, bot_token_file, ref="main", workers=WORKERS):
        sprite = sprite_name(name, self.org)
        for url in repos:
            remote.check_repo_url(url)
        folders = [remote.repo_name(url) for url in repos]
        twice = sorted({f for f in folders if folders.count(f) > 1})
        if twice:
            raise Failed(f"two repositories would clone into {', '.join(twice)}")
        bot = secret_file("--bot-token-file", pathlib.Path(bot_token_file).expanduser()) if bot_token_file else None
        urls = endpoints(workers)

        self.say(f"{sprite}: the Sprite")
        self.ensure_sprite(sprite, config=IDLE)
        self.sprites.upload("uploading the provisioning steps", sprite, HERE / "remote.py", REMOTE)
        self.say(f"{sprite}: secrets")
        bot = bot or self.bot_token(sprite)
        if bot is not None:
            self.remote("writing BOT_TOKEN", sprite, "secret", "BOT_TOKEN", stdin=bot)
        self.say(f"{sprite}: Claude Code configuration, skills, and hooks")
        self.remote("replacing the image's Claude Code configuration", sprite, "claude", "--tools", urls["tools"], *self.owner_identity())
        self.sprites.upload("uploading the installer", sprite, ROOT / "install.py", INSTALLER)
        self.sprites.guest("installing the skills", sprite, ["python3", "-I", INSTALLER, "all", "--agent", "claude", "--ref", ref])
        self.sprites.guest("updating the skills", sprite, ["sh", "-c", SKIT_UPDATE])
        self.remote("writing the shell environment", sprite, "env", "--gateway", urls["gateway"], "--telemetry", urls["telemetry"])
        self.say(f"{sprite}: repositories")
        self.remote("cloning the repositories", sprite, "repos", *repos)
        self.remote("configuring land work", sprite, "land", "--relay", urls["relay"], *repos)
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

    def exists(self, name):
        """Whether the project's Sprite is there: `exists` exits 0 when it is and ABSENT when it is not."""
        return self.sprites.get(sprite_name(name, self.org)) is not None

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

    def scan(self, sprite, needles_file):
        """Whether the Sprite holds any of the needles' values, by secretscan.py run there with them inside it."""
        made = json.loads(pathlib.Path(needles_file).expanduser().read_text())
        self.say(f"{sprite}: scanning for {len({n['name'] for n in made})} values")
        found = self.sprites.guest("scanning the Sprite", sprite, ["python3", "-I", "-"],
                                   stdin=Value("<the scan with its needles>", secretscan.program(made)), ok=(0, 1))
        return found == 1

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
    new.add_argument("--bot-token-file", help="the file holding the Sprite's bot token (default: the Sprite keeps the one "
                     "it holds, or the gateway issues one)")
    new.add_argument("--ref", default="main", help="the branch of this repository to install (default main)")
    new.add_argument("--workers", default=WORKERS, help=f"the workers.dev subdomain of tools, telemetry, and the relay (default {WORKERS})")
    sub.add_parser("list", help="the project Sprites")
    sub.add_parser("exists", help="exit 0 when the project's Sprite is there, 3 when it is not").add_argument("name")
    ssh = sub.add_parser("ssh", help="a shell on a project's Sprite, writing its SSH entry for Claude Desktop")
    ssh.add_argument("name")
    ssh.add_argument("--port", help="instead, forward LOCAL[:REMOTE] to the Sprite's 127.0.0.1 until interrupted")
    destroy = sub.add_parser("destroy", help="delete a project's Sprite, after confirmation")
    destroy.add_argument("name")
    destroy.add_argument("--yes", action="store_true", help="skip the confirmation")
    scan = sub.add_parser("scan", help=f"look for secret values on a Sprite; exit {FOUND} when one is there")
    scan.add_argument("sprite", help="the Sprite's full name, such as bot-engineer or project-blog")
    scan.add_argument("--needles", required=True, help="the file `secretscan.py needles` wrote")
    return p


def main(argv=None, runner=None, **kw):
    a = parser().parse_args(argv)
    say = kw.pop("say", lambda line: print(line, flush=True))
    runner = runner or (DryRun(say) if a.dry_run else Shell())
    try:
        projects = Projects(runner, a.org or sprites2.default_org(), say=say, **kw)
        if a.command == "new":
            projects.new(a.name, a.repo, a.bot_token_file, a.ref, a.workers)
        elif a.command == "exists":
            return 0 if projects.exists(a.name) else ABSENT
        elif a.command == "list":
            projects.list()
        elif a.command == "ssh":
            projects.ssh(a.name, a.port)
        elif a.command == "scan":
            return FOUND if projects.scan(a.sprite, a.needles) else 0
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
