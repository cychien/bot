"""sprites: `project` provisions a project's Sprite in a fixed, idempotent sequence, refuses in phase 1, and never lets a
secret reach an argument, an output, or any file but its own on the Sprite."""
import contextlib
import io
import json
import os
import pathlib
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[1]
SPRITES = ROOT / "services" / "sprites"
sys.path.insert(0, str(SPRITES))

import project  # noqa: E402
import remote  # noqa: E402

BOT = "bot-SECRET-4f1c9e"
OAUTH = "sk-ant-oat01-SECRET-77aa"
KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIK0wner owner@laptop"
URL = "https://project-blog-ab12.sprites.app"
REMOTE_PY = f"{SPRITES / 'remote.py'}:/tmp/sprites-remote.py"
INSTALL_PY = f"{ROOT / 'install.py'}:/tmp/bot-install.py"
EXEC = ["fly", "sprites", "exec", "-o", "acme", "-s", "project-blog"]


class Fake:
    """Fly as a script of answers: which Sprites exist, the URL, and which step fails."""

    dry = False

    def __init__(self, existing=(), url=f"URL: {URL}\nAuth: sprite\n", fail_on=None):
        self.existing, self.url, self.fail_on, self.calls = set(existing), url, fail_on, []

    def run(self, argv, stdin=None, capture=False):
        self.calls.append((argv, stdin))
        if self.fail_on and self.fail_on in argv:
            return 1, ""
        if argv[0] != "fly":
            return 0, ""
        if argv[2] == "list" and capture:
            return 0, "".join(f"{name}\n" for name in sorted(self.existing))
        if argv[2] == "create":
            self.existing.add(argv[4])
        if argv[2] == "url":
            return 0, self.url
        return 0, ""


class Harness(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = pathlib.Path(tmp.name).resolve()
        self.home = self.base / "laptop"
        (self.home / ".ssh").mkdir(parents=True)
        (self.home / ".ssh" / "id_ed25519.pub").write_text(KEY + "\n")
        (self.home / ".ssh" / "id_ed25519").write_text("private\n")
        self.bot = self.base / "bot-token"
        self.bot.write_text(BOT + "\n")
        self.oauth = self.base / "oauth-token"
        self.oauth.write_text(OAUTH + "\n")
        self.phase_file = self.base / "phase.json"
        self.phase(2)
        self.said = []

    def phase(self, n):
        self.phase_file.write_text(json.dumps({"phase": n}))

    def main(self, *argv, runner=None, ask=None):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = project.main(list(argv), runner=runner, home=self.home, phase_file=self.phase_file,
                                ask=ask or (lambda prompt: self.fail(f"asked {prompt!r}")), say=self.said.append, fly="fly")
        return code, out.getvalue() + "\n".join(self.said), err.getvalue()

    def new(self, runner, *extra, before=()):
        return self.main(*before, "--org", "acme", "new", "blog", "--repo", "https://github.com/o/blog.git", "--repo",
                         "https://github.com/o/notes", "--bot-token-file", str(self.bot), "--oauth-token-file",
                         str(self.oauth), *extra, runner=runner)

    def fresh_sequence(self):
        return [
            (["fly", "sprites", "list", "--prefix", "project-", "-q", "-o", "acme"], None),
            (["fly", "sprites", "create", "--skip-console", "project-blog", "-o", "acme"], None),
            (["fly", "sprites", "config", "update", "--url-auth", "sprite", "-o", "acme", "-s", "project-blog"], None),
            (["fly", "sprites", "url", "-o", "acme", "-s", "project-blog"], None),
            ([*EXEC, "--file", REMOTE_PY, "--stdin", "--", "python3", "/tmp/sprites-remote.py", "secret", "BOT_TOKEN"],
             self.bot),
            ([*EXEC, "--file", REMOTE_PY, "--stdin", "--", "python3", "/tmp/sprites-remote.py", "secret",
              "CLAUDE_CODE_OAUTH_TOKEN"], self.oauth),
            ([*EXEC, "--file", REMOTE_PY, "--no-stdin", "--", "python3", "/tmp/sprites-remote.py", "claude", "--tools",
              "https://tools.xyz030206.workers.dev/mcp"], None),
            ([*EXEC, "--file", INSTALL_PY, "--no-stdin", "--", "python3", "/tmp/bot-install.py", "all", "--agent",
              "claude", "--ref", "main"], None),
            ([*EXEC, "--file", REMOTE_PY, "--no-stdin", "--", "python3", "/tmp/sprites-remote.py", "env", "--gateway",
              "https://gateway.xyz030206.workers.dev", "--telemetry",
              "https://telemetry.xyz030206.workers.dev/otlp/v1/logs"], None),
            ([*EXEC, "--file", REMOTE_PY, "--no-stdin", "--", "python3", "/tmp/sprites-remote.py", "repos",
              "https://github.com/o/blog.git", "https://github.com/o/notes"], None),
            ([*EXEC, "--file", REMOTE_PY, "--no-stdin", "--", "python3", "/tmp/sprites-remote.py", "land", "--relay",
              "https://land-relay.xyz030206.workers.dev", "https://github.com/o/blog.git", "https://github.com/o/notes"],
             None),
            ([*EXEC, "--file", REMOTE_PY, "--stdin", "--", "python3", "/tmp/sprites-remote.py", "sshd", "--port", "2222"],
             self.home / ".ssh" / "id_ed25519.pub"),
            ([*EXEC, "--file", REMOTE_PY, "--no-stdin", "--", "python3", "/tmp/sprites-remote.py", "box", "--sprite",
              "project-blog", "--url", URL, "--project", "blog", "--dir-name", "blog", "--desk",
              "wss://chat.xyz030206.workers.dev/v1/box/connect", "--tools", "https://tools.xyz030206.workers.dev/mcp",
              "--telemetry", "https://telemetry.xyz030206.workers.dev/otlp/v1/logs", "--gateway",
              "https://gateway.xyz030206.workers.dev", "--doorbell-port", "8080"], None),
            ([*EXEC, "--file", REMOTE_PY, "--no-stdin", "--", "python3", "/tmp/sprites-remote.py", "check", "--user",
              "sprite"], None),
        ]


class New(Harness):
    def test_a_fresh_project_runs_every_step_in_order(self):
        fly = Fake()
        code, out, err = self.new(fly)
        self.assertEqual((code, err), (0, ""))
        self.assertEqual(fly.calls, self.fresh_sequence())
        self.assertIn("project-blog: ready. `project console blog` for a shell; VS Code Remote-SSH connects to project-blog.", out)

    def test_a_rerun_skips_the_create_and_repeats_the_rest(self):
        fly = Fake()
        self.new(fly)
        entry = (self.home / ".ssh" / "projects" / "blog.conf").read_text()
        fly.calls.clear()
        code, _, _ = self.new(fly)
        self.assertEqual(code, 0)
        self.assertEqual(fly.calls, [c for c in self.fresh_sequence() if c[0][2] != "create"])
        self.assertEqual((self.home / ".ssh" / "projects" / "blog.conf").read_text(), entry)
        self.assertEqual((self.home / ".ssh" / "config").read_text().count("Include projects/*.conf"), 1)

    def test_an_existing_sprite_of_another_project_does_not_count(self):
        fly = Fake(existing={"project-blogger"})
        self.new(fly)
        self.assertIn((["fly", "sprites", "create", "--skip-console", "project-blog", "-o", "acme"], None), fly.calls)

    def test_phase_one_refuses_before_any_command(self):
        self.phase(1)
        fly = Fake()
        code, _, err = self.new(fly)
        self.assertEqual(code, 1)
        self.assertEqual(fly.calls, [])
        self.assertEqual(err, f"project new: {self.phase_file} says phase 1, and project Sprites are phase 2: flip the "
                              "phase first (services/README.md)\n")
        self.assertFalse((self.home / ".ssh" / "projects").exists())

    def test_an_unknown_phase_refuses(self):
        self.phase_file.write_text('{"phase": 3}')
        fly = Fake()
        code, _, err = self.new(fly)
        self.assertEqual((code, fly.calls), (1, []))
        self.assertEqual(err, f"project new: {self.phase_file}: phase is 3, not 1 or 2\n")

    def test_dry_run_prints_every_command_and_runs_none(self):
        self.phase(1)
        with mock.patch.object(subprocess, "run", side_effect=AssertionError("ran a command")):
            code, out, err = self.new(None, "--ref", "feat/assistant", before=["--dry-run"])
        lines = [line for line in self.said if line.startswith("  $ ")]
        self.assertEqual((code, err), (0, ""))
        self.assertEqual(self.said[0], "Phase 1: a real run refuses. What it would run in phase 2:")
        self.assertEqual(len(lines), 14)
        self.assertEqual(lines[1], "  $ fly sprites create --skip-console project-blog -o acme")
        self.assertEqual(lines[4], f"  $ fly sprites exec -o acme -s project-blog --file {REMOTE_PY} --stdin -- python3 "
                                   f"/tmp/sprites-remote.py secret BOT_TOKEN < {self.bot}")
        self.assertIn("all --agent claude --ref feat/assistant", lines[7])
        self.assertIn("--url '<the URL of project-blog>'", lines[12])
        self.assertEqual(self.said[-1], f"  write {self.home / '.ssh' / 'projects' / 'blog.conf'} and include it from "
                                        f"{self.home / '.ssh' / 'config'}")
        self.assertNotIn(BOT, out)
        self.assertFalse((self.home / ".ssh" / "projects").exists())

    def test_no_secret_reaches_an_argument_or_the_output(self):
        fly = Fake()
        code, out, err = self.new(fly)
        self.assertEqual(code, 0)
        argv = json.dumps([c[0] for c in fly.calls])
        for value in (BOT, OAUTH, "SECRET"):
            self.assertNotIn(value, argv)
            self.assertNotIn(value, out + err)

    def test_a_failed_step_stops_the_sequence_and_names_it(self):
        fly = Fake(fail_on="box")
        code, _, err = self.new(fly)
        self.assertEqual(code, 1)
        self.assertEqual(err, "project new: installing the box failed (exit 1)\n")
        self.assertEqual(len(fly.calls), 13)
        self.assertIn("box", fly.calls[-1][0])
        self.assertFalse((self.home / ".ssh" / "projects").exists())

    def test_no_url_from_fly_stops_before_any_secret(self):
        fly = Fake(url="Auth: sprite\n")
        code, _, err = self.new(fly)
        self.assertEqual(code, 1)
        self.assertEqual(err, "project new: `fly sprites url` printed no URL for project-blog\n")
        self.assertEqual(len(fly.calls), 4)

    def test_bad_input_refuses_before_any_command(self):
        empty = self.base / "empty"
        empty.write_text("")
        cases = {
            ("new", "Blog", "--repo", "r/blog"): "project new: 'Blog': a project name is lowercase letters, digits, and "
                                                 "dashes, at most 40\n",
            ("new", "a" * 41, "--repo", "r/blog"): f"project new: '{'a' * 41}': a project name is lowercase letters, "
                                                   "digits, and dashes, at most 40\n",
            ("new", "blog", "--repo", "o/x.git", "--repo", "p/x"): "project new: two repositories would clone into x\n",
            ("new", "blog", "--repo", "r/blog", "--ssh-key", str(self.base / "none.pub")):
                f"project new: --ssh-key {self.base / 'none.pub'}: no such file\n",
            ("new", "blog", "--repo", "https://github.com/o/notes", "--repo", "https://owner:ghp_SECRET@github.com/o/blog.git"):
                "project new: https://github.com/o/blog.git: the URL carries credentials; use one without them (a private "
                "repository gets its credentials another way)\n",
            ("new", "blog", "--repo", "https://ghp_SECRET@github.com:443/o/blog.git"):
                "project new: https://github.com:443/o/blog.git: the URL carries credentials; use one without them (a "
                "private repository gets its credentials another way)\n",
        }
        for argv, message in cases.items():
            fly = Fake()
            code, _, err = self.main(*argv, "--bot-token-file", str(self.bot), "--oauth-token-file", str(self.oauth),
                                     runner=fly)
            self.assertEqual((code, err, fly.calls), (1, message, []), argv)
        fly = Fake()
        code, _, err = self.main("new", "blog", "--repo", "r/blog", "--bot-token-file", str(empty), "--oauth-token-file",
                                 str(self.oauth), runner=fly)
        self.assertEqual((code, err, fly.calls), (1, f"project new: --bot-token-file {empty}: not a file holding a value\n", []))
        code, _, err = self.main("new", "blog", "--repo", "r/blog", "--bot-token-file", str(self.bot),
                                 "--oauth-token-file", str(self.base / "missing"), runner=fly)
        self.assertEqual((code, err), (1, f"project new: --oauth-token-file {self.base / 'missing'}: no such file\n"))
        (self.home / ".ssh" / "id_ed25519.pub").unlink()
        code, _, err = self.main("new", "blog", "--repo", "r/blog", "--bot-token-file", str(self.bot),
                                 "--oauth-token-file", str(self.oauth), runner=fly)
        self.assertEqual((code, err, fly.calls), (1, f"project new: no public key in {self.home / '.ssh'}; name one with "
                                                     "--ssh-key\n", []))


class Reach(Harness):
    def test_list_shows_only_project_sprites(self):
        fly = Fake()
        self.assertEqual(self.main("list", runner=fly)[0], 0)
        self.assertEqual(fly.calls, [(["fly", "sprites", "list", "--prefix", "project-"], None)])

    def test_console_opens_the_projects_sprite(self):
        fly = Fake()
        self.assertEqual(self.main("--org", "acme", "console", "blog", runner=fly)[0], 0)
        self.assertEqual(fly.calls, [(["fly", "sprites", "console", "-o", "acme", "-s", "project-blog"], None)])

    def test_ssh_writes_the_vs_code_entry_then_connects(self):
        config = self.home / ".ssh" / "config"
        config.write_text("Host other\n  User me\n")
        fly = Fake()
        self.assertEqual(self.main("--org", "acme", "ssh", "blog", runner=fly)[0], 0)
        self.assertEqual(fly.calls, [(["ssh", "project-blog"], None)])
        projects = self.home / ".ssh" / "projects"
        self.assertEqual((projects / "blog.conf").read_text(), "\n".join([
            "Host project-blog",
            "  HostName project-blog",
            "  User sprite",
            "  ProxyCommand fly sprites proxy -W :2222 -o acme -s project-blog",
            f"  UserKnownHostsFile {projects / 'blog.known_hosts'}",
            "  StrictHostKeyChecking accept-new",
            "  ServerAliveInterval 30",
            f"  IdentityFile {self.home / '.ssh' / 'id_ed25519'}",
            "  IdentitiesOnly yes",
        ]) + "\n")
        self.assertEqual(config.read_text(), "Include projects/*.conf\n\nHost other\n  User me\n")
        self.assertEqual(stat.S_IMODE((projects / "blog.conf").stat().st_mode), 0o600)
        self.main("--org", "acme", "ssh", "blog", runner=fly)
        self.assertEqual(config.read_text(), "Include projects/*.conf\n\nHost other\n  User me\n")

    def test_ssh_without_a_private_key_file_leaves_the_identity_to_the_agent(self):
        (self.home / ".ssh" / "id_ed25519").unlink()
        self.main("ssh", "blog", runner=Fake())
        entry = (self.home / ".ssh" / "projects" / "blog.conf").read_text()
        self.assertIn("  ProxyCommand fly sprites proxy -W :2222 -s project-blog\n", entry)
        self.assertNotIn("IdentityFile", entry)
        self.assertEqual((self.home / ".ssh" / "config").read_text(), "Include projects/*.conf\n")

    def test_ssh_port_forwards_to_sshd_instead(self):
        fly = Fake()
        self.assertEqual(self.main("ssh", "blog", "--port", "2201", runner=fly)[0], 0)
        self.assertEqual(fly.calls, [(["fly", "sprites", "proxy", "2201:2222", "-s", "project-blog"], None)])
        self.assertFalse((self.home / ".ssh" / "projects").exists())

    def test_destroy_needs_the_name_typed_back(self):
        fly = Fake()
        self.main("ssh", "blog", runner=fly)
        fly.calls.clear()
        prompts = []
        code, _, err = self.main("destroy", "blog", runner=fly, ask=lambda p: prompts.append(p) or "blo")
        self.assertEqual((code, err, fly.calls), (1, "project destroy: not confirmed; nothing destroyed\n", []))
        self.assertEqual(prompts, ["Destroy project-blog and everything on it? Type blog to confirm: "])
        self.assertTrue((self.home / ".ssh" / "projects" / "blog.conf").exists())
        code, _, _ = self.main("--org", "acme", "destroy", "blog", runner=fly, ask=lambda p: "blog\n")
        self.assertEqual(code, 0)
        self.assertEqual(fly.calls, [(["fly", "sprites", "destroy", "--yes", "-o", "acme", "-s", "project-blog"], None)])
        self.assertEqual(list((self.home / ".ssh" / "projects").iterdir()), [])

    def test_destroy_yes_skips_the_question(self):
        fly = Fake()
        self.assertEqual(self.main("destroy", "blog", "--yes", runner=fly)[0], 0)
        self.assertEqual(fly.calls, [(["fly", "sprites", "destroy", "--yes", "-s", "project-blog"], None)])

    def test_destroy_closed_input_destroys_nothing(self):
        fly = Fake()

        def closed(prompt):
            raise EOFError

        code, _, err = self.main("destroy", "blog", runner=fly, ask=closed)
        self.assertEqual((code, err, fly.calls), (1, "project destroy: stopped\n", []))

    def test_a_failed_destroy_keeps_the_ssh_entry(self):
        fly = Fake(fail_on="destroy")
        self.main("ssh", "blog", runner=fly)
        code, _, err = self.main("destroy", "blog", "--yes", runner=fly)
        self.assertEqual((code, err), (1, "project destroy: destroying the Sprite failed (exit 1)\n"))
        self.assertTrue((self.home / ".ssh" / "projects" / "blog.conf").exists())


FAKE_SPRITE_ENV = """#!{python}
import json, os, pathlib, sys
state = pathlib.Path(os.environ["FAKE_STATE"])
services = json.loads((state / "services.json").read_text()) if (state / "services.json").exists() else {{}}
with open(state / "calls.jsonl", "a") as log:
    log.write(json.dumps(sys.argv[1:]) + "\\n")
_, verb, name, *rest = sys.argv[1:]
if (state / "fail").exists() and verb in (state / "fail").read_text().split():
    sys.exit(f"500: {{verb}} failed")
if verb == "get":
    if name not in services:
        sys.exit("404: service not found")
    print(json.dumps(services[name]))
elif verb == "delete":
    services.pop(name)
elif verb == "create":
    if name in services:
        sys.exit("409: service exists")
    flags = dict(zip(rest[0::2], rest[1::2]))
    services[name] = {{"name": name, "cmd": flags["--cmd"],
                      "args": flags["--args"].split(",") if "--args" in flags else [],
                      **({{"http_port": int(flags["--http-port"])}} if "--http-port" in flags else {{}}),
                      "state": {{"status": "running"}}}}
(state / "services.json").write_text(json.dumps(services))
"""

FAKE_APT = """#!/bin/sh
echo "apt-get $*" >> "$FAKE_STATE/apt.log"
if [ "$1" = install ]; then printf '#!/bin/sh\\n' > "$FAKE_BIN/sshd"; chmod +x "$FAKE_BIN/sshd"; fi
"""

FAKE_KEYGEN = """#!/bin/sh
while [ $# -gt 1 ]; do [ "$1" = -f ] && out="$2"; shift; done
echo private > "$out"; echo "ssh-ed25519 HOSTKEY" > "$out.pub"
"""


class Sprite:
    """A Sprite on this machine: `fly sprites exec` runs the uploaded remote.py in a sandbox home with fake sprite-env,
    sshd, apt-get, and ssh-keygen; the skills installer is simulated by what skit leaves behind."""

    dry = False

    def __init__(self, base):
        self.home = base / "sprite-home"
        self.bin = base / "sprite-bin"
        self.state = base / "sprite-state"
        for folder in (self.home, self.bin, self.state):
            folder.mkdir()
        self.tool("sprite-env", FAKE_SPRITE_ENV.format(python=sys.executable))
        self.tool("apt-get", FAKE_APT)
        self.tool("ssh-keygen", FAKE_KEYGEN)
        self.tool("sudo", '#!/bin/sh\necho "sudo $*" >> "$FAKE_STATE/apt.log"\nshift\nexec "$@"\n')
        self.tool("node", "#!/bin/sh\n")
        self.tool("claude", "#!/bin/sh\n")
        self.env = {"HOME": str(self.home), "USER": "sprite", "LOGNAME": "sprite", "FAKE_STATE": str(self.state),
                    "FAKE_BIN": str(self.bin),
                    "PATH": os.pathsep.join([str(self.bin), os.path.dirname(sys.executable), "/usr/bin", "/bin"])}
        self.outputs, self.calls, self.existing = [], [], set()

    def tool(self, name, text):
        path = self.bin / name
        path.write_text(text)
        path.chmod(0o755)

    def run(self, argv, stdin=None, capture=False):
        self.calls.append(argv)
        verb = argv[2]
        if verb == "list":
            return 0, "".join(f"{n}\n" for n in self.existing)
        if verb == "create":
            self.existing.add(argv[4])
        if verb == "url":
            return 0, f"{URL}\n"
        if verb != "exec":
            return 0, ""
        uploads = {dest: src for src, dest in (argv[i + 1].rsplit(":", 1) for i, a in enumerate(argv) if a == "--file")}
        command = argv[argv.index("--") + 1:]
        if command[1] == "/tmp/bot-install.py":
            self.skit()
            return 0, ""
        return self.remote(uploads[command[1]], command[2:], stdin)

    def remote(self, script, args, stdin=None):
        with open(stdin, "rb") if stdin else open(os.devnull, "rb") as f:
            r = subprocess.run([sys.executable, script, *args], stdin=f, env=self.env, cwd=self.home,
                               capture_output=True, text=True)
        self.outputs.append(r.stdout + r.stderr)
        return r.returncode, r.stdout

    def skit(self):
        skill = self.home / ".agents" / "skills" / "guard"
        skill.mkdir(parents=True, exist_ok=True)
        link = self.home / ".claude" / "skills" / "guard"
        link.parent.mkdir(parents=True, exist_ok=True)
        if not link.is_symlink():
            link.symlink_to(skill, target_is_directory=True)
        settings_file = self.home / ".claude" / "settings.json"
        settings = json.loads(settings_file.read_text())
        settings["hooks"] = {"PreToolUse": [{"hooks": [{"type": "command", "command": "hook_runtime.py"}]}]}
        settings_file.write_text(json.dumps(settings))
        if not (self.home / ".agents" / "skit" / "source" / ".git").is_dir():
            self.commit_box("")

    def commit_box(self, code):
        """What skit's checkout holds after it moves to a commit whose box main.ts is `code`."""
        source = self.home / ".agents" / "skit" / "source"
        main = source / "services" / "box" / "src" / "main.ts"
        main.parent.mkdir(parents=True, exist_ok=True)
        main.write_text(code)
        git = ["git", "-C", str(source), "-c", "user.name=t", "-c", "user.email=t@t"]
        subprocess.run([*git, "init", "-q"], check=True)
        subprocess.run([*git, "add", "-A"], check=True)
        subprocess.run([*git, "commit", "-q", "--allow-empty", "-m", "box"], check=True)

    def services_calls(self):
        log = self.state / "calls.jsonl"
        return [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []

    def flys_preinstalled_claude(self):
        (self.home / ".claude" / "skills" / "fly-sprites").mkdir(parents=True)
        (self.home / ".claude" / "skills" / "fly-sprites" / "SKILL.md").write_text("fly\n")
        (self.home / ".claude" / "settings.json").write_text(json.dumps({"permissions": {"defaultMode": "bypassPermissions"}}))
        (self.home / ".claude.json").write_text(json.dumps({"userID": "u1", "bypassPermissionsModeAccepted": True,
                                                            "mcpServers": {"fly": {"type": "stdio", "command": "fly"}}}))


class OnTheSprite(Harness):
    """`project new` end to end against a Sprite simulated on this machine: the uploaded remote.py really runs."""

    def setUp(self):
        super().setUp()
        self.sprite = Sprite(self.base)
        self.sprite.flys_preinstalled_claude()
        self.origin = self.base / "blog"
        subprocess.run(["git", "init", "-q", str(self.origin)], check=True)
        subprocess.run(["git", "-C", str(self.origin), "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q",
                        "--allow-empty", "-m", "first"], check=True)

    def provision(self):
        self.said.clear()
        return self.main("new", "blog", "--repo", str(self.origin), "--bot-token-file", str(self.bot),
                         "--oauth-token-file", str(self.oauth), runner=self.sprite)

    def test_a_fresh_sprite_ends_with_our_configuration_and_both_services(self):
        code, _, err = self.provision()
        self.assertEqual((code, err), (0, ""), self.sprite.outputs)
        h = self.sprite.home
        self.assertEqual(self.sprite.outputs[-1], "check: ok\n")
        self.assertEqual(json.loads((h / ".claude" / "settings.json").read_text())["permissions"], {"defaultMode": "default"})
        self.assertEqual(json.loads((h / ".claude.json").read_text()), {
            "userID": "u1",
            "mcpServers": {"tools": {"type": "http", "url": "https://tools.xyz030206.workers.dev/mcp",
                                     "headers": {"Authorization": "Bearer ${BOT_TOKEN}"}}},
        })
        backup = h / ".claude.fly"
        self.assertTrue((backup / ".claude" / "skills" / "fly-sprites" / "SKILL.md").is_file())
        self.assertIn("bypassPermissions", (backup / ".claude.json").read_text())
        self.assertEqual(sorted(p.name for p in (h / ".claude" / "skills").iterdir()), ["guard"])
        self.assertTrue((h / "blog" / ".git").is_dir())
        self.assertEqual(json.loads((h / ".agents" / "box" / "config.json").read_text()), {
            "sprite": "project-blog",
            "url": URL,
            "project": {"name": "blog", "dir": str(h / "blog")},
            "desk": "wss://chat.xyz030206.workers.dev/v1/box/connect",
            "tools": "https://tools.xyz030206.workers.dev/mcp",
            "telemetry": "https://telemetry.xyz030206.workers.dev/otlp/v1/logs",
            "gateway": "https://gateway.xyz030206.workers.dev",
            "claude": str(self.sprite.bin / "claude"),
            "modelAuth": {"kind": "subscription"},
            "hold": {"graceS": 60, "processGraceS": 21600, "doorbellPort": 8080},
        })
        creates = [c for c in self.sprite.services_calls() if c[1] == "create"]
        self.assertEqual(creates, [
            ["services", "create", "sshd", "--cmd", str(self.sprite.bin / "sshd"), "--args",
             f"-D,-e,-f,{h / '.agents' / 'sshd' / 'sshd_config'}", "--no-stream"],
            ["services", "create", "box", "--cmd", str(h / ".agents" / "box" / "run"), "--http-port", "8080", "--no-stream"],
        ])
        self.assertEqual((self.sprite.state / "apt.log").read_text(), "".join([
            "sudo -n env DEBIAN_FRONTEND=noninteractive apt-get update -qq\n",
            "apt-get update -qq\n",
            "sudo -n env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq openssh-server\n",
            "apt-get install -y -qq openssh-server\n",
        ]))

    def test_a_rerun_changes_nothing_and_recreates_no_service(self):
        self.provision()
        snapshot = self.files()
        calls = len(self.sprite.services_calls())
        self.sprite.calls.clear()
        code, _, err = self.provision()
        self.assertEqual((code, err), (0, ""), self.sprite.outputs)
        self.assertEqual(self.files(), snapshot)
        again = self.sprite.services_calls()[calls:]
        self.assertEqual([c[1] for c in again], ["get", "get", "get", "get"])
        self.assertNotIn("create", [c[2] for c in self.sprite.calls])
        self.assertFalse((self.sprite.home / ".claude.fly-2").exists())
        self.assertEqual((self.sprite.home / ".ssh" / "authorized_keys").read_text(), KEY + "\n")
        self.assertEqual((self.sprite.home / ".profile").read_text(), remote.PROFILE_LINE + "\n")

    def test_secrets_live_only_in_their_own_files(self):
        self.provision()
        h = self.sprite.home
        secrets = h / ".agents" / "secrets"
        self.assertEqual((secrets / "BOT_TOKEN").read_text(), BOT + "\n")
        self.assertEqual((secrets / "CLAUDE_CODE_OAUTH_TOKEN").read_text(), OAUTH + "\n")
        self.assertEqual(stat.S_IMODE(secrets.stat().st_mode), 0o700)
        for name in ("BOT_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"):
            self.assertEqual(stat.S_IMODE((secrets / name).stat().st_mode), 0o600)
        holders = [p.relative_to(h) for p in h.rglob("*") if p.is_file() and not p.is_symlink()
                   and any(s in p.read_text(errors="replace") for s in (BOT, OAUTH))]
        self.assertEqual(sorted(map(str, holders)), [".agents/secrets/BOT_TOKEN", ".agents/secrets/CLAUDE_CODE_OAUTH_TOKEN"])
        seen = json.dumps([self.sprite.outputs, self.sprite.calls, self.sprite.services_calls(), self.said])
        self.assertNotIn(BOT, seen)
        self.assertNotIn(OAUTH, seen)

    def test_a_shell_and_the_box_wrapper_get_the_secrets_from_their_files(self):
        self.provision()
        h = self.sprite.home
        shell = subprocess.run(["sh", "-c", '. "$HOME/.profile"; printf "%s|%s|%s" "$BOT_TOKEN" "$CLAUDE_CODE_OAUTH_TOKEN" '
                                '"$OTEL_EXPORTER_OTLP_HEADERS"'], env=self.sprite.env, capture_output=True, text=True)
        self.assertEqual(shell.stdout, f"{BOT}|{OAUTH}|Authorization=Bearer {BOT}")
        node = self.sprite.bin / "node"
        node.write_text('#!/bin/sh\nprintf "%s|%s|%s|%s" "$PWD" "$BOT_TOKEN" "$CLAUDE_CODE_OAUTH_TOKEN" "$*"\n')
        box = subprocess.run([str(h / ".agents" / "box" / "run")], env={"PATH": "/usr/bin:/bin"}, capture_output=True, text=True)
        main = h / ".agents" / "skit" / "source" / "services" / "box" / "src" / "main.ts"
        self.assertEqual(box.stdout, f"{h / 'blog'}|{BOT}|{OAUTH}|{main} run")

    def files(self):
        h = self.sprite.home
        return {str(p.relative_to(h)): p.read_bytes() for p in h.rglob("*")
                if p.is_file() and ".git" not in p.relative_to(h).parts}


class RemoteSteps(unittest.TestCase):
    """Each remote step alone, for the edges the end-to-end run does not reach."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.sprite = Sprite(pathlib.Path(tmp.name).resolve())

    def step(self, *args, stdin_text=None):
        r = subprocess.run([sys.executable, str(SPRITES / "remote.py"), *args], input=stdin_text, env=self.sprite.env,
                           cwd=self.sprite.home, capture_output=True, text=True)
        return r.returncode, r.stdout, r.stderr

    def test_a_secret_must_be_one_known_non_empty_line(self):
        self.assertEqual(self.step("secret", "BOT_TOKEN", stdin_text="\n"),
                         (1, "", "remote.py secret: BOT_TOKEN: the file must hold the value on one line\n"))
        self.assertEqual(self.step("secret", "BOT_TOKEN", stdin_text="a\nb\n")[0], 1)
        self.assertEqual(self.step("secret", "ANTHROPIC_API_KEY", stdin_text="x\n"),
                         (1, "", "remote.py secret: unknown secret ANTHROPIC_API_KEY\n"))
        self.assertFalse((self.sprite.home / ".agents" / "secrets").exists())
        self.assertEqual(self.step("secret", "BOT_TOKEN", stdin_text=f"  {BOT}  \n"), (0, "secret BOT_TOKEN: written\n", ""))
        self.assertEqual((self.sprite.home / ".agents" / "secrets" / "BOT_TOKEN").read_text(), BOT + "\n")

    def test_claude_on_a_sprite_without_flys_configuration(self):
        code, out, _ = self.step("claude", "--tools", "https://t/mcp")
        self.assertEqual(code, 0)
        self.assertEqual(out, "claude: settings and the tools MCP server written\n")
        self.assertFalse((self.sprite.home / ".claude.fly").exists())
        self.assertEqual(json.loads((self.sprite.home / ".claude" / "settings.json").read_text()),
                         {"permissions": {"defaultMode": "default"}})

    def test_claude_keeps_an_earlier_backup(self):
        (self.sprite.home / ".claude.fly").mkdir()
        self.sprite.flys_preinstalled_claude()
        code, out, _ = self.step("claude", "--tools", "https://t/mcp")
        self.assertEqual(code, 0)
        self.assertEqual(out.splitlines()[0], f"claude: Fly's configuration moved to {self.sprite.home / '.claude.fly-2'}")
        self.assertTrue((self.sprite.home / ".claude.fly-2" / ".claude" / "settings.json").is_file())
        self.assertEqual(list((self.sprite.home / ".claude.fly").iterdir()), [])

    def test_repos_refuses_a_folder_that_is_not_its_clone(self):
        (self.sprite.home / "blog").mkdir()
        code, _, err = self.step("repos", "https://github.com/o/blog.git")
        self.assertEqual((code, err), (1, f"remote.py repos: {self.sprite.home / 'blog'} exists and is not a clone of "
                                          "https://github.com/o/blog.git\n"))
        other = self.sprite.home / "notes"
        subprocess.run(["git", "init", "-q", str(other)], check=True)
        subprocess.run(["git", "-C", str(other), "remote", "add", "origin", "https://github.com/o/other"], check=True)
        code, _, err = self.step("repos", "git@github.com:o/notes.git")
        self.assertEqual((code, err), (1, f"remote.py repos: {other} is a clone of https://github.com/o/other, not "
                                          "git@github.com:o/notes.git\n"))

    def test_repos_refuses_a_url_with_credentials_and_never_shows_them(self):
        code, out, err = self.step("repos", "https://owner:ghp_SECRET@github.com/o/blog.git")
        self.assertEqual((code, out, err), (1, "", "remote.py repos: https://github.com/o/blog.git: the URL carries "
                                                   "credentials; use one without them (a private repository gets its "
                                                   "credentials another way)\n"))
        self.assertFalse((self.sprite.home / "blog").exists())
        for url in ("https://github.com/o/blog.git", "git@github.com:o/notes.git", "ssh://git@github.com/o/site.git",
                    "/srv/repos/site", "file:///srv/repos/site"):
            remote.check_repo_url(url)
        for url in ("http://token@example.com/o/x", "HTTPS://u:p@github.com/o/x", "ssh://git:pw@github.com/o/x"):
            with self.assertRaises(remote.Failed):
                remote.check_repo_url(url)

    def test_repos_never_shows_the_credentials_in_an_existing_clones_origin(self):
        notes = self.sprite.home / "notes"
        subprocess.run(["git", "init", "-q", str(notes)], check=True)
        subprocess.run(["git", "-C", str(notes), "remote", "add", "origin", "https://owner:ghp_FAKE123@github.com/o/notes"],
                       check=True)
        code, out, err = self.step("repos", "https://github.com/o/notes.git")
        self.assertEqual((code, out, err), (1, "", f"remote.py repos: {notes} is a clone of https://github.com/o/notes, not "
                                                   "https://github.com/o/notes.git\n"))
        cases = {"https://owner:ghp_FAKE123@github.com/o/x": "https://github.com/o/x",
                 "http://ghp_FAKE123@example.com:8080/o/x": "http://example.com:8080/o/x",
                 "ssh://git:ghp_FAKE123@github.com/o/x": "ssh://github.com/o/x",
                 "https://github.com/o/x": "https://github.com/o/x",
                 "ssh://git@github.com/o/x": "ssh://git@github.com/o/x",
                 "git@github.com:o/x.git": "git@github.com:o/x.git",
                 "/srv/repos/site": "/srv/repos/site"}
        self.assertEqual({url: remote.without_credentials(url) for url in cases}, cases)

    def test_repo_names(self):
        cases = {"https://github.com/o/blog.git": "blog", "https://github.com/o/blog/": "blog",
                 "git@github.com:o/notes.git": "notes", "git@github.com:notes": "notes", "/srv/repos/site": "site"}
        self.assertEqual({url: remote.repo_name(url) for url in cases}, cases)
        for bad in ("https://github.com/o/.git", "https://github.com/o/.hidden"):
            with self.assertRaises(remote.Failed):
                remote.repo_name(bad)

    def test_land_configures_the_runner_for_each_cloned_github_repository_that_ran_land_setup(self):
        h, state = self.sprite.home, self.sprite.state
        fake = h / ".agents" / "skit" / "source" / "skills" / "shared" / "land" / "scripts" / "land.py"
        fake.parent.mkdir(parents=True)
        fake.write_text("import json, os, sys\n"
                        "open(os.path.join(os.environ['FAKE_STATE'], 'land.log'), 'a').write(json.dumps(sys.argv[1:]) + '\\n')\n")
        git = lambda *a: subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@t", *a], check=True, capture_output=True)
        origins = {}
        for name, setup in (("blog", True), ("notes", False)):
            origins[name] = self.sprite.state / f"origin-{name}"
            git("init", "-q", "-b", "main", str(origins[name]))
            if setup:
                (origins[name] / ".github").mkdir()
                (origins[name] / ".github" / "land.json").write_text("{}\n")
                git("-C", str(origins[name]), "add", "-A")
            git("-C", str(origins[name]), "commit", "-q", "--allow-empty", "-m", "first")
            git("clone", "-q", str(origins[name]), str(h / name))
        urls = ["https://github.com/o/blog.git", "git@github.com:o/notes.git", "https://gitlab.com/o/wiki"]

        self.assertEqual(self.step("land", "--relay", "https://relay", *urls), (0, "land: the box works land for o/blog\n", ""))
        (origins["notes"] / ".github").mkdir()
        (origins["notes"] / ".github" / "land.json").write_text("{}\n")
        git("-C", str(origins["notes"]), "add", "-A")
        git("-C", str(origins["notes"]), "commit", "-q", "-m", "land setup")
        self.assertEqual(self.step("land", "--relay", "https://relay", *urls),
                         (0, "land: the box works land for o/blog, o/notes\n", ""))
        git("-C", str(origins["blog"]), "switch", "-q", "-c", "trunk")
        git("-C", str(origins["blog"]), "rm", "-q", ".github/land.json")
        git("-C", str(origins["blog"]), "commit", "-q", "-m", "a default branch without land setup")
        git("-C", str(origins["blog"]), "branch", "-q", "-D", "main")
        self.assertEqual(self.step("land", "--relay", "https://relay", *urls),
                         (0, "land: the box works land for o/notes\n", ""))
        self.assertEqual([json.loads(line) for line in (state / "land.log").read_text().splitlines()], [
            ["runner", "install", "--relay", "https://relay", "--repo", f"o/blog={h / 'blog'}", "--apply"],
            ["runner", "install", "--relay", "https://relay", "--repo", f"o/blog={h / 'blog'}", "--repo",
             f"o/notes={h / 'notes'}", "--apply"],
            ["runner", "install", "--relay", "https://relay", "--repo", f"o/notes={h / 'notes'}", "--apply"],
        ])
        empty = self.sprite.state / "origin-empty"
        git("init", "-q", "--bare", str(empty))
        git("clone", "-q", str(empty), str(h / "empty"))
        self.assertEqual(self.step("land", "--relay", "https://relay", "https://github.com/o/empty", *urls),
                         (0, "land: the box works land for o/notes\n", ""))
        self.assertEqual(json.loads((state / "land.log").read_text().splitlines()[-1]),
                         ["runner", "install", "--relay", "https://relay", "--repo", f"o/notes={h / 'notes'}", "--apply"])
        runner_json = h / ".agents" / "land" / "runner.json"
        runner_json.parent.mkdir(parents=True)
        runner_json.write_text("{}")
        self.assertEqual(self.step("land", "--relay", "https://relay", "https://gitlab.com/o/wiki"),
                         (0, "land: no repository here ran land setup\n", ""))
        self.assertFalse(runner_json.exists())

    def test_github_slugs(self):
        self.assertEqual([remote.github_slug(u) for u in (
            "https://github.com/o/blog.git", "https://github.com/o/blog/", "git@github.com:o/my.site.git",
            "ssh://git@github.com/o/blog", "https://gitlab.com/o/blog", "https://github.com/o", "/srv/blog")],
            ["o/blog", "o/blog", "o/my.site", "o/blog", None, None, None])

    def test_sshd_keeps_other_keys_and_restarts_on_a_changed_config(self):
        ssh = self.sprite.home / ".ssh"
        ssh.mkdir()
        (ssh / "authorized_keys").write_text("ssh-rsa OTHER")
        self.assertEqual(self.step("sshd", "--port", "2222", stdin_text=KEY + "\n")[0], 0)
        self.assertEqual((ssh / "authorized_keys").read_text(), f"ssh-rsa OTHER\n{KEY}\n")
        self.assertEqual(self.step("sshd", "--port", "2223", stdin_text=KEY)[0], 0)
        self.assertEqual((ssh / "authorized_keys").read_text(), f"ssh-rsa OTHER\n{KEY}\n")
        self.assertEqual(self.step("sshd", "--port", "2223", stdin_text=KEY)[0], 0)
        self.assertEqual([c[1] for c in self.sprite.services_calls()], ["get", "create", "get", "restart", "get"])
        config = (self.sprite.home / ".agents" / "sshd" / "sshd_config").read_text()
        self.assertTrue(config.startswith("Port 2223\n"))
        self.assertIn("AllowUsers sprite\n", config)
        self.assertIn("PasswordAuthentication no\n", config)
        self.assertEqual(self.step("sshd", "--port", "2223", stdin_text="not a key"),
                         (1, "", "remote.py sshd: the SSH key file must hold one public key\n"))

    def test_box_needs_the_skills_checkout_to_hold_it(self):
        args = ["box", "--sprite", "project-blog", "--url", URL, "--project", "blog", "--dir-name", "blog", "--desk",
                "wss://d", "--tools", "https://t", "--telemetry", "https://o", "--gateway", "https://g", "--doorbell-port", "8080"]
        main = self.sprite.home / ".agents" / "skit" / "source" / "services" / "box" / "src" / "main.ts"
        self.assertEqual(self.step(*args), (1, "", f"remote.py box: {main} is missing: the checkout has no box; "
                                                   "pick a ref that has it with --ref\n"))
        self.assertEqual(self.sprite.services_calls(), [])

    def test_box_restarts_when_what_it_reads_at_start_changes_and_is_replaced_when_its_definition_does(self):
        self.sprite.commit_box("")

        def box(port="8080", desk="wss://d"):
            return self.step("box", "--sprite", "project-blog", "--url", URL, "--project", "blog", "--dir-name", "blog",
                             "--desk", desk, "--tools", "https://t", "--telemetry", "https://o", "--gateway", "https://g",
                             "--doorbell-port", port)

        outputs = [box(), box()]
        self.step("secret", "BOT_TOKEN", stdin_text="rotated\n")
        outputs += [box(), box(desk="wss://other"), box(port="8081")]
        self.assertEqual([o[1] for o in outputs], ["service box: created\n", "service box: unchanged\n",
                                                   "service box: restarted\n", "service box: restarted\n",
                                                   "service box: created\n"])
        self.assertEqual([c[1] for c in self.sprite.services_calls()],
                         ["get", "create", "get", "get", "restart", "get", "restart", "get", "delete", "create"])
        self.assertEqual(self.step("secret", "BOT_TOKEN", stdin_text="rotated\n")[0], 0)
        self.assertEqual(box(port="8081")[1], "service box: unchanged\n")
        remote_runner_json = self.sprite.home / ".agents" / "land" / "runner.json"
        remote_runner_json.parent.mkdir(parents=True)
        remote_runner_json.write_text('{"relay": "https://r", "repos": {"o/blog": "/b"}}')
        self.assertEqual(box(port="8081")[1], "service box: restarted\n")

    def test_box_restarts_when_the_skills_checkout_moves_to_a_commit_that_changes_only_its_code(self):
        self.sprite.commit_box("")

        def box():
            return self.step("box", "--sprite", "project-blog", "--url", URL, "--project", "blog", "--dir-name", "blog",
                             "--desk", "wss://d", "--tools", "https://t", "--telemetry", "https://o", "--gateway",
                             "https://g", "--doorbell-port", "8080")

        config = self.sprite.home / ".agents" / "box" / "config.json"
        self.assertEqual(box(), (0, "service box: created\n", ""))
        written = config.read_text()
        self.sprite.commit_box("console.log('new box')\n")
        self.assertEqual(box(), (0, "service box: restarted\n", ""))
        self.assertEqual(config.read_text(), written)
        self.assertEqual(box(), (0, "service box: unchanged\n", ""))
        self.assertEqual([c[1] for c in self.sprite.services_calls()], ["get", "create", "get", "restart", "get"])

    def test_a_restart_that_failed_is_done_by_the_next_run(self):
        self.sprite.commit_box("")
        fail = self.sprite.state / "fail"

        def box():
            return self.step("box", "--sprite", "project-blog", "--url", URL, "--project", "blog", "--dir-name", "blog",
                             "--desk", "wss://d", "--tools", "https://t", "--telemetry", "https://o", "--gateway",
                             "https://g", "--doorbell-port", "8080")

        def sshd(port):
            return self.step("sshd", "--port", port, stdin_text=KEY)

        self.assertEqual([box()[0], sshd("2222")[0]], [0, 0])
        self.step("secret", "BOT_TOKEN", stdin_text="rotated\n")
        fail.write_text("restart")
        self.assertEqual(box(), (1, "", "remote.py box: sprite-env services restart box exited 1: 500: restart failed\n"))
        self.assertEqual(sshd("2223"), (1, "", "remote.py sshd: sprite-env services restart sshd exited 1: 500: restart "
                                                "failed\n"))
        fail.unlink()
        self.assertEqual([box(), sshd("2223")], [(0, "service box: restarted\n", ""), (0, "service sshd: restarted\n", "")])
        self.assertEqual([box(), sshd("2223")], [(0, "service box: unchanged\n", ""), (0, "service sshd: unchanged\n", "")])

    @unittest.skipUnless(shutil.which("node"), "node is not installed")
    def test_the_box_reads_the_configuration_this_step_writes(self):
        self.sprite.commit_box("")
        code, _, err = self.step("box", "--sprite", "project-blog", "--url", URL, "--project", "blog", "--dir-name",
                                 "blog", "--desk", "wss://chat.a.workers.dev/v1/box/connect", "--tools",
                                 "https://tools.a.workers.dev/mcp", "--telemetry", "https://telemetry.a.workers.dev/otlp/v1/logs",
                                 "--gateway", "https://gateway.a.workers.dev", "--doorbell-port", "8080")
        self.assertEqual((code, err), (0, ""))
        reader = ("import { loadConfig } from %s;"
                  "const c = loadConfig({ BOT_TOKEN: 'b' }, process.argv[1]);"
                  "console.log(JSON.stringify({ sprite: c.sprite, url: c.url.href, project: c.project, desk: c.desk.href,"
                  " modelAuth: c.modelAuth, hold: c.hold, runnerJson: c.land.runnerJson }));") % json.dumps((ROOT / "services/box/src/config.ts").as_uri())
        r = subprocess.run(["node", "--input-type=module", "-e", reader, str(self.sprite.home / ".agents" / "box")],
                           capture_output=True, text=True)
        self.assertEqual(r.stderr, "")
        self.assertEqual(json.loads(r.stdout), {
            "sprite": "project-blog", "url": URL + "/", "project": {"name": "blog", "dir": str(self.sprite.home / "blog")},
            "desk": "wss://chat.a.workers.dev/v1/box/connect", "modelAuth": {"kind": "subscription"},
            "hold": {"graceS": 60, "processGraceS": 21600, "doorbellPort": 8080},
            "runnerJson": str(self.sprite.home / ".agents" / "land" / "runner.json"),
        })

    def test_check_names_every_problem(self):
        h = self.sprite.home
        self.sprite.flys_preinstalled_claude()
        code, out, err = self.step("check", "--user", "root")
        self.assertEqual(code, 1)
        self.assertEqual(out, "".join(f"check: {p}\n" for p in [
            "runs as sprite, the SSH entry logs in as root",
            f"{h / '.claude' / 'settings.json'} still sets bypassPermissions",
            f"{h / '.claude.json'} still sets bypassPermissions",
            f"{h / '.claude' / 'settings.json'} registers no hooks",
            "the tools MCP server is missing",
            f"{h / '.claude' / 'skills' / 'fly-sprites'} is not one of ours",
            "service sshd is missing",
            "service box is missing",
        ]))
        self.assertEqual(err, "remote.py check: 8 problems\n")


if __name__ == "__main__":
    unittest.main()
