"""sprites: `project` provisions a project's Sprite on Sprites 2 in a fixed, idempotent sequence, with a bot token the
gateway issues and the Claude Code token every project shares, and never lets a secret reach an argument, an output,
or any file but its own on the Sprite."""
import contextlib
import http.server
import io
import json
import os
import pathlib
import shlex
import shutil
import stat
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[1]
SPRITES = ROOT / "services" / "sprites"
sys.path.insert(0, str(SPRITES))

import bootstrap  # noqa: E402
import project  # noqa: E402
import template  # noqa: E402
import remote  # noqa: E402
import sprites2  # noqa: E402

BOT = "bot-SECRET-4f1c9e"
OAUTH = "sk-ant-oat01-SECRET-77aa"
ISSUED = "sg_SECRET_issued_9d"
URL = "https://http--project-blog--default--acme.sprites.app"
SSH = ["ssh", "-T", "-o", "BatchMode=yes"]
CONTROL = [*SSH, "acme@sprites.dev"]
GUEST = [*SSH, "project-blog--default--acme@sprites.dev"]
SCP = ["scp", "-q", "-o", "BatchMode=yes"]
IDLE_JSON = '{"config":{"auto_idle":"suspend","idle_timeout_ms":300000}}'
TEMPLATE_JSON = '{"config":{"auto_idle":"suspend","idle_timeout_ms":300000,"max_cpus":8,"max_ram_gb":8,"max_disk_gb":100}}'
NOT_FOUND = '{"error":{"code":"not_found","details":{"id":"x"},"message":"Resource not found.","request_id":null},"type":"error"}\n'


def control(line):
    return [*CONTROL, line]


def guest(*words):
    return [*GUEST, shlex.join(words)]


def step(*words):
    return guest("python3", "-I", "/tmp/sprites-remote.py", *words)


class ControlPlane:
    """The Sprites 2 control plane as a script of answers: which Sprites exist, with what idle config and public URLs,
    and which command fails."""

    dry = False

    def __init__(self, existing=(), public=(), config=None, fail_on=None, holds_bot_token=False):
        idle = dict(config or project.IDLE)
        self.sprites = {name: {"config": dict(idle), "public": set(public)} for name in existing}
        self.fail_on, self.calls, self.holds_bot_token = fail_on, [], holds_bot_token

    def control(self, words):
        verb, name = words[1], words[2] if len(words) > 2 else None
        if verb == "list":
            return 0, json.dumps({"data": [{"name": n, "status": "suspended"} for n in sorted(self.sprites)]}) + "\n"
        if verb in ("get", "delete", "update") and name not in self.sprites:
            return 1, NOT_FOUND
        if verb == "get":
            s = self.sprites[name]
            settings = {"auth": "public" if "http" in s["public"] else "sprite",
                        "services": {svc: {"auth": "public"} for svc in sorted(s["public"] - {"http"})}}
            return 0, json.dumps({"data": {"name": name, "status": "running", "config": s["config"],
                                           "url_settings": settings}}) + "\n"
        if verb == "create":
            self.sprites[name] = {"config": json.loads(words[4])["config"], "public": set()}
            return 0, '{"type":"sprite_status","status":"running"}\n{"type":"vm","status":"running"}\n'
        if verb == "update":
            self.sprites[name]["config"].update(json.loads(words[4])["config"])
        if verb == "delete":
            del self.sprites[name]
        return 0, '{"type":"ok"}\n'

    def run(self, argv, stdin=None, capture=False):
        self.calls.append((argv, stdin))
        if self.fail_on and any(self.fail_on in a for a in argv):
            return 1, ""
        if argv[:4] == SSH and "--default--" not in argv[4]:
            return self.control(shlex.split(argv[5]))
        return self.guest(argv, stdin)

    def guest(self, argv, stdin):
        if argv[-1].endswith("has-secret BOT_TOKEN"):
            return 0, "yes\n" if self.holds_bot_token else "no\n"
        return 0, ""


class TemplatePlane(ControlPlane):
    """The control plane with the template's checkpoints."""

    def __init__(self, checkpoints=(), **kw):
        super().__init__(**kw)
        self.checkpoints = list(checkpoints)

    def control(self, words):
        if words[0] == "checkpoint" and words[1] == "list":
            return 0, json.dumps({"checkpoints": [{"id": f"cp:vol:{c}", "local_id": c, "name": f"cp:vol:{c}"} for c in self.checkpoints], "id": words[2], "type": "checkpoints"}) + "\n"
        if words[0] == "checkpoint":
            self.checkpoints.append(words[2])
            return 0, '{"type":"checkpoint","id":"%s"}\n' % words[2]
        return super().control(words)


class QuietHandler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass


class Harness(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = pathlib.Path(tmp.name).resolve()
        self.home = self.base / "laptop"
        (self.home / ".ssh").mkdir(parents=True)
        self.bot = self.base / "bot-token"
        self.bot.write_text(BOT + "\n")
        self.said, self.issued = [], []

    def issue(self, sprite):
        self.issued.append(sprite)
        return ISSUED

    def main(self, *argv, runner=None, ask=None):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = project.main(list(argv), runner=runner, home=self.home, issue=self.issue,
                                ask=ask or (lambda prompt: self.fail(f"asked {prompt!r}")), say=self.said.append)
        return code, out.getvalue() + "\n".join(self.said), err.getvalue()

    def new(self, runner, *extra, before=()):
        return self.main(*before, "--org", "acme", "new", "blog", "--repo", "https://github.com/o/blog.git", "--repo",
                         "https://github.com/o/notes", "--bot-token-file", str(self.bot), *extra,
                         runner=runner)

    def provisioning(self, secrets=None):
        """Every command after the Sprite is in place, in order."""
        return [
            ([*SCP, str(SPRITES / "remote.py"), "project-blog--default--acme@sprites.dev:/tmp/sprites-remote.py"], None),
            *(secrets if secrets is not None else [(step("secret", "BOT_TOKEN"), self.bot)]),
            (step("claude", "--tools", "https://tools.xyz030206.workers.dev/mcp"), None),
            ([*SCP, str(ROOT / "install.py"), "project-blog--default--acme@sprites.dev:/tmp/bot-install.py"], None),
            (guest("python3", "-I", "/tmp/bot-install.py", "all", "--agent", "claude", "--ref", "main"), None),
            (guest("sh", "-c", project.SKIT_UPDATE), None),
            (step("env", "--gateway", "https://gateway.hirebucky.com", "--telemetry",
                  "https://telemetry.xyz030206.workers.dev/otlp/v1/logs"), None),
            (step("repos", "https://github.com/o/blog.git", "https://github.com/o/notes"), None),
            (step("land", "--relay", "https://land-relay.xyz030206.workers.dev", "https://github.com/o/blog.git",
                  "https://github.com/o/notes"), None),
            (step("box", "--sprite", "project-blog", "--url", URL, "--project", "blog", "--dir-name", "blog", "--desk",
                  "wss://app.hirebucky.com/v1/box/connect", "--tools", "https://tools.xyz030206.workers.dev/mcp",
                  "--telemetry", "https://telemetry.xyz030206.workers.dev/otlp/v1/logs", "--gateway",
                  "https://gateway.hirebucky.com", "--doorbell-port", "8080"), None),
            (step("preview"), None),
            (step("check", "--user", "sprite"), None),
        ]

    def fresh_sequence(self, secrets=None):
        return [
            (control("sprite get project-blog"), None),
            (control(f"sprite create project-blog --input-json '{IDLE_JSON}'"), None),
            (control("sprite get project-blog"), None),
            *self.provisioning(secrets),
        ]


class New(Harness):
    def test_a_fresh_project_runs_every_step_in_order(self):
        plane = ControlPlane()
        code, out, err = self.new(plane)
        self.assertEqual((code, err), (0, ""))
        self.assertEqual(plane.calls, self.fresh_sequence())
        self.assertEqual(plane.sprites["project-blog"]["config"], {"auto_idle": "suspend", "idle_timeout_ms": 300000})
        self.assertIn("project-blog: ready. `ssh project-blog` for a shell; Claude Desktop's SSH session connects to "
                      "project-blog.", out)

    def test_a_rerun_reads_the_sprite_once_and_repeats_the_rest(self):
        plane = ControlPlane()
        self.new(plane)
        entry = (self.home / ".ssh" / "projects" / "blog.conf").read_text()
        plane.calls.clear()
        code, _, _ = self.new(plane)
        self.assertEqual(code, 0)
        self.assertEqual(plane.calls, [(control("sprite get project-blog"), None), *self.provisioning()])
        self.assertEqual((self.home / ".ssh" / "projects" / "blog.conf").read_text(), entry)
        self.assertEqual((self.home / ".ssh" / "config").read_text().count("Include projects/*.conf"), 1)

    def test_an_existing_sprite_with_another_idle_policy_is_updated(self):
        plane = ControlPlane(existing={"project-blog"}, config={"auto_idle": True, "idle_timeout_ms": 30000})
        code, _, err = self.new(plane)
        self.assertEqual((code, err), (0, ""))
        self.assertEqual(plane.calls[:2], [(control("sprite get project-blog"), None),
                                           (control(f"sprite update project-blog --input-json '{IDLE_JSON}'"), None)])
        self.assertIn("project-blog: the updated settings apply from its next cold start", self.said)

    def test_a_public_url_stops_before_anything_reaches_the_sprite(self):
        for public, named in (({"http"}, "http"), ({"admin", "blog-pr-1", "http"}, "http, admin")):
            plane = ControlPlane(existing={"project-blog"}, public=public, config={"auto_idle": False})
            code, _, err = self.new(plane)
            self.assertEqual(code, 1)
            self.assertEqual(err, f"project new: project-blog has URLs not shown private ({named}); make them private "
                                  "first, as in `ssh acme@sprites.dev sprite update project-blog --private`\n")
            self.assertEqual(plane.calls, [(control("sprite get project-blog"), None)])

    def test_a_sprite_whose_url_setting_is_not_shown_counts_as_public(self):
        plane = ControlPlane(existing={"project-blog"})
        plane.control = lambda words: (0, json.dumps({"data": {"name": "project-blog", "config": project.IDLE}}) + "\n")
        code, _, err = self.new(plane)
        self.assertEqual((code, err), (1, "project new: project-blog has URLs not shown private (http); make them private "
                                          "first, as in `ssh acme@sprites.dev sprite update project-blog --private`\n"))
        self.assertEqual(len(plane.calls), 1)

    def bare_new(self, runner):
        return self.main("--org", "acme", "new", "blog", "--repo", "https://github.com/o/blog.git", "--repo",
                         "https://github.com/o/notes", runner=runner)

    def test_with_no_token_file_the_gateway_issues_the_bot_token_and_no_claude_token_reaches_the_sprite(self):
        plane = ControlPlane()
        code, out, err = self.bare_new(plane)
        self.assertEqual((code, err), (0, ""))
        self.assertEqual(self.issued, ["project-blog"])
        sent = [(argv, stdin.text if isinstance(stdin, project.Value) else stdin) for argv, stdin in plane.calls]
        self.assertEqual(sent, self.fresh_sequence([(step("has-secret", "BOT_TOKEN"), None),
                                                    (step("secret", "BOT_TOKEN"), ISSUED)]))
        self.assertIn("project-blog: a bot token from the gateway", self.said)
        self.assertNotIn(ISSUED, out + err + json.dumps([c[0] for c in plane.calls]) + repr([c[1] for c in plane.calls]))

    def test_a_sprite_that_holds_a_bot_token_keeps_it_and_nothing_is_issued(self):
        plane = ControlPlane(holds_bot_token=True)
        code, _, err = self.bare_new(plane)
        self.assertEqual((code, err, self.issued), (0, "", []))
        self.assertEqual(plane.calls, self.fresh_sequence([(step("has-secret", "BOT_TOKEN"), None)]))
        self.assertIn("project-blog: keeps its bot token", self.said)

    def test_the_gateway_issues_a_token_only_for_a_sprite_it_has_none_for(self):
        issue = project.issue_from_gateway(self.home)
        with self.assertRaisesRegex(project.Failed, "not connected to the gateway"):
            issue("project-blog")
        answers = {"project-blog": (201, {"sprite": "project-blog", "token": ISSUED}),
                   "project-taken": (409, {"error": "exists", "message": "x"})}
        seen = []

        class Gateway(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["content-length"])))
                seen.append((self.path, self.headers["authorization"], body))
                status, answer = answers[body["sprite"]]
                self.send_response(status)
                self.end_headers()
                self.wfile.write(json.dumps(answer).encode())

            def log_message(self, *args):
                pass

        server = http.server.HTTPServer(("127.0.0.1", 0), Gateway)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        config = self.home / ".agents" / "gateway" / "config.json"
        config.parent.mkdir(parents=True)
        config.write_text(json.dumps({"url": f"http://127.0.0.1:{server.server_port}/", "token": "laptop-token"}))
        self.assertEqual(issue("project-blog"), ISSUED)
        with self.assertRaisesRegex(project.Failed, r"project-taken has a bot token on the gateway but the Sprite holds "
                                                    r"none; revoke project-taken on http://127\.0\.0\.1:\d+/admin"):
            issue("project-taken")
        self.assertEqual(seen[0], ("/v1/sprites/token", "Bearer laptop-token", {"sprite": "project-blog"}))

    def test_dry_run_prints_every_command_and_runs_none(self):
        with mock.patch.object(subprocess, "run", side_effect=AssertionError("ran a command")):
            code, out, err = self.new(None, "--ref", "feat/assistant", before=["--dry-run"])
        lines = [line for line in self.said if line.startswith("  $ ")]
        self.assertEqual((code, err), (0, ""))
        self.assertEqual(len(lines), 15)
        self.assertEqual(lines[1], f"  $ ssh -T -o BatchMode=yes acme@sprites.dev "
                                   f"{shlex.quote(f'sprite create project-blog --input-json {shlex.quote(IDLE_JSON)}')}")
        self.assertEqual(lines[4], f"  $ ssh -T -o BatchMode=yes project-blog--default--acme@sprites.dev "
                                   f"'python3 -I /tmp/sprites-remote.py secret BOT_TOKEN' < {self.bot}")
        self.assertIn("all --agent claude --ref feat/assistant", lines[7])
        self.assertIn(f"--url {URL}", lines[12])
        self.assertEqual(self.said[-1], f"  write {self.home / '.ssh' / 'projects' / 'blog.conf'} and include it from "
                                        f"{self.home / '.ssh' / 'config'}")
        self.assertNotIn(BOT, out)
        self.assertFalse((self.home / ".ssh" / "projects").exists())

    def test_no_secret_reaches_an_argument_or_the_output(self):
        plane = ControlPlane()
        code, out, err = self.new(plane)
        self.assertEqual(code, 0)
        argv = json.dumps([c[0] for c in plane.calls])
        for value in (BOT, OAUTH, "SECRET"):
            self.assertNotIn(value, argv)
            self.assertNotIn(value, out + err)

    def test_a_failed_step_stops_the_sequence_and_names_it(self):
        plane = ControlPlane(fail_on=" box ")
        code, _, err = self.new(plane)
        self.assertEqual(code, 1)
        self.assertEqual(err, "project new: installing the box failed (exit 1)\n")
        self.assertEqual(plane.calls, self.fresh_sequence()[:-2])
        self.assertFalse((self.home / ".ssh" / "projects").exists())

    def test_a_control_plane_error_is_named_with_its_code(self):
        plane = ControlPlane()
        plane.control = lambda words: (0, '{"type":"error","error":{"code":"quota_exceeded","message":"Too many '
                                          'Sprites.","request_id":"GN4c"}}\n')
        code, _, err = self.new(plane)
        self.assertEqual((code, err), (1, "project new: reading project-blog: quota_exceeded: Too many Sprites., request "
                                          "GN4c\n"))
        self.assertEqual(len(plane.calls), 1)

    def test_bad_input_refuses_before_any_command(self):
        empty = self.base / "empty"
        empty.write_text("")
        cases = {
            ("new", "Blog", "--repo", "r/blog"): "project new: 'Blog': a project name is lowercase letters, digits, and "
                                                 "single dashes, at most 34 in acme\n",
            ("new", "a--b", "--repo", "r/blog"): "project new: 'a--b': a project name is lowercase letters, digits, and "
                                                 "single dashes, at most 34 in acme\n",
            ("new", "a" * 35, "--repo", "r/blog"): f"project new: '{'a' * 35}': a project name is lowercase letters, "
                                                   "digits, and single dashes, at most 34 in acme\n",
            ("new", "blog", "--repo", "o/x.git", "--repo", "p/x"): "project new: two repositories would clone into x\n",
            ("new", "blog", "--repo", "https://github.com/o/notes", "--repo", "https://owner:ghp_SECRET@github.com/o/blog.git"):
                "project new: https://github.com/o/blog.git: the URL carries credentials; use one without them (a private "
                "repository gets its credentials another way)\n",
            ("new", "blog", "--repo", "https://ghp_SECRET@github.com:443/o/blog.git"):
                "project new: https://github.com:443/o/blog.git: the URL carries credentials; use one without them (a "
                "private repository gets its credentials another way)\n",
        }
        for argv, message in cases.items():
            plane = ControlPlane()
            code, _, err = self.main("--org", "acme", *argv, "--bot-token-file", str(self.bot), runner=plane)
            self.assertEqual((code, err, plane.calls), (1, message, []), argv)
        plane = ControlPlane()
        code, _, err = self.main("new", "a" * 34, "--repo", "r/blog", "--bot-token-file", str(self.bot), runner=plane)
        self.assertEqual(err, f"project new: '{'a' * 34}': a project name is lowercase letters, digits, and single "
                              "dashes, at most 31 in bot-979\n")
        code, _, err = self.main("new", "blog", "--repo", "r/blog", "--bot-token-file", str(empty), runner=plane)
        self.assertEqual((code, err, plane.calls), (1, f"project new: --bot-token-file {empty}: not a file holding a value\n", []))
        code, _, err = self.main("new", "blog", "--repo", "r/blog", "--bot-token-file", str(self.base / "missing"), runner=plane)
        self.assertEqual((code, err), (1, f"project new: --bot-token-file {self.base / 'missing'}: no such file\n"))


class Reach(Harness):
    def test_list_shows_only_project_sprites_with_their_status(self):
        plane = ControlPlane(existing={"project-blog", "exp-p1", "project-notes"})
        self.assertEqual(self.main("--org", "acme", "list", runner=plane)[0], 0)
        self.assertEqual(plane.calls, [(control("sprite list"), None)])
        self.assertEqual(self.said, ["project-blog  suspended", "project-notes  suspended"])

    def test_ssh_writes_the_entry_then_connects_through_guest_ssh(self):
        config = self.home / ".ssh" / "config"
        config.write_text("Host other\n  User me\n")
        plane = ControlPlane()
        self.assertEqual(self.main("--org", "acme", "ssh", "blog", runner=plane)[0], 0)
        self.assertEqual(plane.calls, [(["ssh", "project-blog"], None)])
        projects = self.home / ".ssh" / "projects"
        self.assertEqual((projects / "blog.conf").read_text(), "Host project-blog\n  HostName sprites.dev\n"
                         "  User project-blog--default--acme\n  RequestTTY auto\n  ServerAliveInterval 30\n")
        self.assertEqual(config.read_text(), "Include projects/*.conf\n\nHost other\n  User me\n")
        self.assertEqual(stat.S_IMODE((projects / "blog.conf").stat().st_mode), 0o600)
        self.main("--org", "acme", "ssh", "blog", runner=plane)
        self.assertEqual(config.read_text(), "Include projects/*.conf\n\nHost other\n  User me\n")

    def test_the_org_defaults_to_sprites_json(self):
        self.main("ssh", "blog", runner=ControlPlane())
        self.assertIn("  User project-blog--default--bot-979\n", (self.home / ".ssh" / "projects" / "blog.conf").read_text())
        self.assertEqual(json.loads((SPRITES / "sprites.json").read_text()), {"org": "bot-979"})

    def test_ssh_port_forwards_a_local_port_to_the_sprites_loopback(self):
        plane = ControlPlane()
        self.assertEqual(self.main("--org", "acme", "ssh", "blog", "--port", "5173", runner=plane)[0], 0)
        self.assertEqual(self.main("--org", "acme", "ssh", "blog", "--port", "3001:3000", runner=plane)[0], 0)
        self.assertEqual(plane.calls, [(["ssh", "-N", "-L", "5173:127.0.0.1:5173", "project-blog"], None),
                                       (["ssh", "-N", "-L", "3001:127.0.0.1:3000", "project-blog"], None)])

    def test_destroy_needs_the_name_typed_back(self):
        plane = ControlPlane(existing={"project-blog"})
        self.main("--org", "acme", "ssh", "blog", runner=plane)
        plane.calls.clear()
        prompts = []
        code, _, err = self.main("--org", "acme", "destroy", "blog", runner=plane,
                                 ask=lambda p: prompts.append(p) or "blo")
        self.assertEqual((code, err, plane.calls), (1, "project destroy: not confirmed; nothing destroyed\n", []))
        self.assertEqual(prompts, ["Destroy project-blog and everything on it? Type blog to confirm: "])
        self.assertTrue((self.home / ".ssh" / "projects" / "blog.conf").exists())
        code, _, _ = self.main("--org", "acme", "destroy", "blog", runner=plane, ask=lambda p: "blog\n")
        self.assertEqual(code, 0)
        self.assertEqual(plane.calls, [(control("sprite delete project-blog"), None)])
        self.assertEqual(plane.sprites, {})
        self.assertEqual(list((self.home / ".ssh" / "projects").iterdir()), [])

    def test_destroy_closed_input_destroys_nothing(self):
        plane = ControlPlane(existing={"project-blog"})

        def closed(prompt):
            raise EOFError

        code, _, err = self.main("destroy", "blog", runner=plane, ask=closed)
        self.assertEqual((code, err, plane.calls), (1, "project destroy: stopped\n", []))

    def test_a_failed_destroy_keeps_the_ssh_entry(self):
        plane = ControlPlane()
        self.main("--org", "acme", "ssh", "blog", runner=plane)
        code, _, err = self.main("--org", "acme", "destroy", "blog", "--yes", runner=plane)
        self.assertEqual((code, err), (1, "project destroy: destroying the Sprite: not_found: Resource not found.\n"))
        self.assertTrue((self.home / ".ssh" / "projects" / "blog.conf").exists())


FAKE_SSH = """#!{python}
import sys
line = sys.argv[-1]
if line.startswith("sprite get"):
    print('{{"data":{{"name":"project-blog","config":{{"auto_idle":"suspend","idle_timeout_ms":300000}},'
          '"url_settings":{{"auth":"sprite"}}}}}}')
elif "--default--" in sys.argv[-2]:
    print("on the Sprite: " + line.split()[3])
"""


class Terminal(Harness):
    def test_each_step_is_announced_before_what_the_sprite_prints_for_it(self):
        bin_dir = self.base / "bin"
        bin_dir.mkdir()
        for name in ("ssh", "scp"):
            (bin_dir / name).write_text(FAKE_SSH.format(python=sys.executable))
            (bin_dir / name).chmod(0o755)
        r = subprocess.run([sys.executable, str(SPRITES / "project.py"), "--org", "acme", "new", "blog", "--repo",
                            "https://github.com/o/blog.git", "--bot-token-file", str(self.bot)], env={**os.environ, "PATH": f"{bin_dir}{os.pathsep}{os.environ['PATH']}",
                                                   "HOME": str(self.home)},
                           capture_output=True, text=True)
        lines = r.stdout.splitlines()
        self.assertEqual((r.returncode, r.stderr), (0, ""))
        self.assertEqual(lines[:4], ["project-blog: the Sprite", "project-blog: secrets", "on the Sprite: secret",
                                     "project-blog: Claude Code configuration, skills, and hooks"])
        self.assertLess(lines.index("project-blog: the box"), lines.index("on the Sprite: box"))


class OwnerIdentity(unittest.TestCase):
    def test_a_project_sprite_commits_as_the_owner_named_in_their_own_gitconfig(self):
        with tempfile.TemporaryDirectory() as tmp:
            projects = project.Projects(None, "acme", home=tmp, issue=lambda *a: None)
            self.assertEqual(projects.owner_identity(), [])
            (pathlib.Path(tmp) / ".gitconfig").write_text('[user]\n\tname = "cy chien"\n\temail = c@example.com\n[core]\n\teditor = vi\n')
            self.assertEqual(projects.owner_identity(), ["--git-name", "cy chien", "--git-email", "c@example.com"])
            (pathlib.Path(tmp) / ".gitconfig").write_text("[user]\n\tname = cy\n")
            self.assertEqual(projects.owner_identity(), [], "a name without an email names no one")


class ControlPlaneAnswers(unittest.TestCase):
    def test_bootstrap_only_stages_named_running_machines(self):
        sprites = mock.Mock(spec=sprites2.Sprites)
        sprites.get.side_effect = [{"status": "running"}, {"status": "suspended"}, None]
        commit = "a" * 40
        with contextlib.redirect_stdout(io.StringIO()) as out:
            bootstrap.bootstrap(sprites, ["bot-a", "bot-b", "project-c"], commit, "archive.tar")
        self.assertIn("bot-b: deferred", out.getvalue())
        self.assertIn("project-c: deferred", out.getvalue())
        sprites.upload.assert_called_once_with("uploading installer", "bot-a", SPRITES / "remote.py", project.REMOTE)
        sprites.guest.assert_called_once_with("installing runtime", "bot-a", ["python3", "-I", project.REMOTE, "runtime", commit], stdin="archive.tar")
        with self.assertRaises(sprites2.Failed):
            bootstrap.bootstrap(sprites, ["bot-template"], commit, "archive.tar")

    def test_every_line_is_an_event_and_an_error_line_raises_wherever_it_is(self):
        self.assertEqual(sprites2.events('{"type":"a"}\n\n{"type":"b"}\n', "s"), [{"type": "a"}, {"type": "b"}])
        failures = {
            '{"type":"a"}\n{"type":"error","error":{"code":"exec_timeout","message":"timed out","request_id":"GN4c"}}\n':
                "s: exec_timeout: timed out, request GN4c",
            '{"type":"error","code":"fork_source_busy","error":"busy"}\n': "s: fork_source_busy: busy",
            '{"type":"error","code":"exec_timeout","message":"timed out","request_id":"r1"}\n':
                "s: exec_timeout: timed out, request r1",
            '{"error":{"code":"forbidden","message":"not allowed"}}\n': "s: forbidden: not allowed",
            '{"error":"bad token"}\n': "s: None: bad token",
            "Error: Unknown command.\n": "s: the control plane answered 'Error: Unknown command.'",
        }
        for text, message in failures.items():
            with self.assertRaises(sprites2.Failed) as caught:
                sprites2.events(text, "s")
            self.assertEqual(str(caught.exception), message, text)

    def test_a_service_url_fits_one_host_label(self):
        self.assertEqual(sprites2.service_url("project-blog", "http", "bot-979"),
                         "https://http--project-blog--default--bot-979.sprites.app")
        self.assertEqual(len(sprites2.service_url("p" * 39, "http", "bot-979")), len("https://.sprites.app") + 63)
        with self.assertRaises(sprites2.Failed):
            sprites2.service_url("p" * 40, "http", "bot-979")

    def test_only_a_not_found_code_means_no_such_sprite(self):
        plane = ControlPlane()
        sprites = sprites2.Sprites(plane, "acme")
        self.assertIsNone(sprites.get("project-blog"))
        plane.control = lambda words: (1, '{"type":"error","code":"forbidden","message":"lookup failed: not_found: image"}\n')
        with self.assertRaises(sprites2.Failed) as caught:
            sprites.get("project-blog")
        self.assertEqual(str(caught.exception), "reading project-blog: forbidden: lookup failed: not_found: image")

    def test_a_nonzero_exit_without_an_error_line_still_fails(self):
        plane = ControlPlane()
        plane.control = lambda words: (255, "")
        with self.assertRaises(sprites2.Failed) as caught:
            sprites2.Sprites(plane, "acme").control("listing", "sprite", "list")
        self.assertEqual(str(caught.exception), "listing failed (exit 255)")


FAKE_SPRITE_ENV = """#!{python}
import json, os, pathlib, sys
state = pathlib.Path(os.environ["FAKE_STATE"])
path = state / "services.json"
services = json.loads(path.read_text()) if path.exists() else {{
    "http": {{"desired_state": "running", "endpoint": {{"port": 8080, "protocol": "http"}}, "restart": "always",
             "exposure": "authenticated"}}}}
with open(state / "calls.jsonl", "a") as log:
    log.write(json.dumps(sys.argv[1:]) + "\\n")
_, verb, *rest = sys.argv[1:]
if (state / "fail").exists() and verb in (state / "fail").read_text().split():
    sys.exit(f"sprite-env: bridge request failed status=500 body={{verb}} failed")
if verb == "list":
    print(json.dumps({{"services": services}}))
elif verb == "get":
    if rest[0] not in services:
        sys.exit('sprite-env: bridge request failed status=404 body={{"error":{{"code":"service_not_found"}}}}')
    print(json.dumps({{"service": services[rest[0]]}}))
elif verb in ("start", "stop"):
    services[rest[0]]["desired_state"] = "running" if verb == "start" else "stopped"
elif verb == "create":
    name, flags, argv = rest[0], rest[1:rest.index("--")], rest[rest.index("--") + 1:]
    flags = dict(zip(flags[0::2], flags[1::2]))
    services[name] = {{"desired_state": "running", "endpoint": {{"port": int(flags["--http-port"]), "protocol": "http"}},
                      "restart": flags["--restart"], "process": {{"argv": argv}}, "exposure": "authenticated"}}
    print(json.dumps({{"services": services}}))
elif verb == "delete":
    services.pop(rest[0])
path.write_text(json.dumps(services))
"""


FAKE_SUDO = """#!{python}
import json, os, pathlib, sys
state = pathlib.Path(os.environ["FAKE_STATE"])
with open(state / "sudo.jsonl", "a") as log:
    log.write(json.dumps(sys.argv[1:]) + "\\n")
if sys.argv[1] == "useradd":
    (state / "preview-user").touch()
if sys.argv[1] == "userdel":
    (state / "preview-user").unlink()
if sys.argv[1] == "touch" and "/.playwright-" in sys.argv[2]:
    (state / "browser-tools").touch()
if sys.argv[1] == "test":
    sys.exit(0 if (state / "browser-tools").exists() else 1)
"""

FAKE_ID = """#!{python}
import os, pathlib, sys
if sys.argv[1:] == ["-u", "preview"]:
    sys.exit(0 if (pathlib.Path(os.environ["FAKE_STATE"]) / "preview-user").exists() else 1)
os.execv("/usr/bin/id", ["id", *sys.argv[1:]])
"""


class Sprite(ControlPlane):
    """A Sprite on this machine behind the control plane: an scp upload lands in a map, and a guest command runs the
    uploaded remote.py in a sandbox home with a fake sprite-env; the skills installer is simulated by what skit leaves
    behind."""

    def __init__(self, base):
        super().__init__()
        self.home = base / "sprite-home"
        self.bin = base / "sprite-bin"
        self.state = base / "sprite-state"
        for folder in (self.home, self.bin, self.state):
            folder.mkdir()
        self.tool("sprite-env", FAKE_SPRITE_ENV.format(python=sys.executable))
        self.tool("node", "#!/bin/sh\n")
        self.tool("claude", "#!/bin/sh\n")
        self.tool("sudo", FAKE_SUDO.format(python=sys.executable))
        self.tool("id", FAKE_ID.format(python=sys.executable))
        self.env = {"HOME": str(self.home), "USER": "sprite", "LOGNAME": "sprite", "FAKE_STATE": str(self.state),
                    "PATH": os.pathsep.join([str(self.bin), os.path.dirname(sys.executable), "/usr/bin", "/bin"])}
        self.outputs, self.uploads = [], {}

    def tool(self, name, text):
        path = self.bin / name
        path.write_text(text)
        path.chmod(0o755)

    def guest(self, argv, stdin):
        if argv[0] == "scp":
            self.uploads[argv[-1].rsplit(":", 1)[1]] = argv[-2]
            return 0, ""
        command = shlex.split(argv[-1])
        if command == ["sh", "-c", project.SKIT_UPDATE]:
            return 0, ""
        assert command[:2] == ["python3", "-I"], command
        if command[2] == "/tmp/bot-install.py":
            self.skit()
            return 0, ""
        return self.remote(self.uploads[command[2]], command[3:], stdin)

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
        jail = source / "services" / "box" / "src" / "preview" / "jail.sh"
        jail.parent.mkdir(parents=True, exist_ok=True)
        jail.write_text("#!/bin/sh\n")
        git = ["git", "-C", str(source), "-c", "user.name=t", "-c", "user.email=t@t"]
        subprocess.run([*git, "init", "-q"], check=True)
        subprocess.run([*git, "add", "-A"], check=True)
        subprocess.run([*git, "commit", "-q", "--allow-empty", "-m", "box"], check=True)

    def services_calls(self):
        log = self.state / "calls.jsonl"
        return [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []

    def images_preinstalled_claude(self):
        (self.home / ".claude" / "skills" / "sprites").mkdir(parents=True)
        (self.home / ".claude" / "skills" / "sprites" / "SKILL.md").write_text("sprites\n")
        (self.home / ".claude" / "settings.json").write_text(json.dumps({"permissions": {"defaultMode": "bypassPermissions"}}))
        (self.home / ".claude.json").write_text(json.dumps({"userID": "u1", "bypassPermissionsModeAccepted": True,
                                                            "mcpServers": {"sprites": {"type": "stdio", "command": "sprite"}}}))


class OnTheSprite(Harness):
    """`project new` end to end against a Sprite simulated on this machine: the uploaded remote.py really runs."""

    def setUp(self):
        super().setUp()
        self.sprite = Sprite(self.base)
        self.sprite.images_preinstalled_claude()
        box = http.server.HTTPServer(("127.0.0.1", 0), QuietHandler)
        threading.Thread(target=box.serve_forever, daemon=True).start()
        self.addCleanup(box.server_close)
        self.addCleanup(box.shutdown)
        self.port = box.server_address[1]
        patcher = mock.patch.object(project, "DOORBELL_PORT", self.port)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.origin = self.base / "blog"
        subprocess.run(["git", "init", "-q", str(self.origin)], check=True)
        subprocess.run(["git", "-C", str(self.origin), "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q",
                        "--allow-empty", "-m", "first"], check=True)

    def provision(self):
        self.said.clear()
        return self.main("--org", "acme", "new", "blog", "--repo", str(self.origin), "--bot-token-file", str(self.bot),
                         runner=self.sprite)

    def test_a_fresh_sprite_ends_with_our_configuration_and_the_box_as_its_http_service(self):
        code, _, err = self.provision()
        self.assertEqual((code, err), (0, ""), self.sprite.outputs)
        h = self.sprite.home
        self.assertEqual(self.sprite.outputs[-1], "check: ok\n")
        self.assertEqual(json.loads((h / ".claude" / "settings.json").read_text())["permissions"], {"defaultMode": "bypassPermissions"})
        self.assertEqual(json.loads((h / ".claude.json").read_text()), {
            "userID": "u1",
            "bypassPermissionsModeAccepted": True,
            "mcpServers": {"tools": {"type": "http", "url": "https://tools.xyz030206.workers.dev/mcp",
                                     "headers": {"Authorization": "Bearer ${BOT_TOKEN}"}}},
            "projects": {str(h / "blog"): {"hasTrustDialogAccepted": True}},
            "hasCompletedOnboarding": True,
        })
        self.assertEqual((h / ".codex" / "config.toml").read_text(), f'[projects.{json.dumps(str(h / "blog"))}]\ntrust_level = "trusted"\n')
        backup = h / ".claude.image"
        self.assertTrue((backup / ".claude" / "skills" / "sprites" / "SKILL.md").is_file())
        self.assertIn("bypassPermissions", (backup / ".claude.json").read_text())
        self.assertEqual(sorted(p.name for p in (h / ".claude" / "skills").iterdir()), ["guard"])
        self.assertTrue((h / "blog" / ".git").is_dir())
        self.assertEqual(json.loads((h / ".agents" / "box" / "config.json").read_text()), {
            "sprite": "project-blog",
            "url": URL,
            "project": {"name": "blog", "dir": str(h / "blog")},
            "desk": "wss://app.hirebucky.com/v1/box/connect",
            "tools": "https://tools.xyz030206.workers.dev/mcp",
            "telemetry": "https://telemetry.xyz030206.workers.dev/otlp/v1/logs",
            "gateway": "https://gateway.hirebucky.com",
            "claude": str(self.sprite.bin / "claude"),
            "modelAuth": {"kind": "gateway"},
            "hold": {"graceS": 60, "processGraceS": 21600, "doorbellPort": self.port},
            "spriteEnv": str(self.sprite.bin / "sprite-env"),
        })
        creates = [c for c in self.sprite.services_calls() if c[1] == "create"]
        self.assertEqual(creates, [["services", "create", "http", "--http-port", str(self.port), "--restart", "always", "--",
                                    str(h / ".agents" / "box" / "run")]])
        self.assertFalse((h / ".agents" / "land" / "runner.json").exists())

    def test_a_rerun_changes_nothing_and_recreates_no_service(self):
        self.provision()
        snapshot = self.files()
        calls = len(self.sprite.services_calls())
        self.sprite.calls.clear()
        code, _, err = self.provision()
        self.assertEqual((code, err), (0, ""), self.sprite.outputs)
        self.assertEqual(self.files(), snapshot)
        self.assertEqual([c[1] for c in self.sprite.services_calls()[calls:]], ["get", "list"])
        self.assertNotIn("service http: restarted\n", self.sprite.outputs)
        self.assertNotIn("create", " ".join(c[0][-1] for c in self.sprite.calls))
        self.assertFalse((self.sprite.home / ".claude.image-2").exists())
        self.assertEqual((self.sprite.home / ".profile").read_text(), remote.PROFILE_LINE + "\n")

    def test_a_rerun_preserves_added_mcp_servers_and_skills(self):
        self.provision()
        state_file = self.sprite.home / ".claude.json"
        state = json.loads(state_file.read_text())
        server = {"type": "stdio", "command": "local-tools"}
        state["mcpServers"]["local"] = server
        state_file.write_text(json.dumps(state))
        skill = self.sprite.home / ".claude" / "skills" / "local"
        skill.mkdir()
        (skill / "SKILL.md").write_text("Local skill")
        code, _, err = self.provision()
        self.assertEqual((code, err), (0, ""), self.sprite.outputs)
        servers = json.loads(state_file.read_text())["mcpServers"]
        self.assertEqual(servers["local"], server)
        self.assertIn("tools", servers)
        self.assertEqual((skill / "SKILL.md").read_text(), "Local skill")

    def test_secrets_live_only_in_their_own_files(self):
        self.provision()
        h = self.sprite.home
        secrets = h / ".agents" / "secrets"
        self.assertEqual((secrets / "BOT_TOKEN").read_text(), BOT + "\n")
        self.assertEqual(sorted(p.name for p in secrets.iterdir()), ["BOT_TOKEN"])
        self.assertEqual(stat.S_IMODE(secrets.stat().st_mode), 0o700)
        self.assertEqual(stat.S_IMODE((secrets / "BOT_TOKEN").stat().st_mode), 0o600)
        holders = [p.relative_to(h) for p in h.rglob("*") if p.is_file() and not p.is_symlink()
                   and any(s in p.read_text(errors="replace") for s in (BOT, OAUTH))]
        self.assertEqual(sorted(map(str, holders)), [".agents/secrets/BOT_TOKEN"])
        seen = json.dumps([self.sprite.outputs, [c[0] for c in self.sprite.calls], self.sprite.services_calls(), self.said])
        self.assertNotIn(BOT, seen)
        self.assertNotIn(OAUTH, seen)

    def test_a_rerun_removes_the_retired_sprite_and_claude_tokens(self):
        self.provision()
        secrets = self.sprite.home / ".agents" / "secrets"
        for name in ("SPRITE_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"):
            (secrets / name).write_text("RETIRED-SECRET\n")
        self.provision()
        self.assertEqual(sorted(p.name for p in secrets.iterdir()), ["BOT_TOKEN"])
        self.assertNotIn("CLAUDE_CODE_OAUTH_TOKEN", (self.sprite.home / ".agents" / "env.sh").read_text())

    def test_only_the_box_wrapper_loads_the_machine_identity(self):
        self.provision()
        h = self.sprite.home
        shell = subprocess.run(["sh", "-c", '. "$HOME/.profile"; printf "%s|%s|%s" "$BOT_TOKEN" "$CLAUDE_CODE_OAUTH_TOKEN" '
                                '"$OTEL_EXPORTER_OTLP_HEADERS"'], env=self.sprite.env, capture_output=True, text=True)
        self.assertEqual((shell.stdout, shell.stderr), ("||", ""))
        child = subprocess.run(["sh", "-c", '. "$HOME/.profile"; printf "%s|%s" "$BOT_TOKEN" "$BOT_GATEWAY_URL"'],
                               env={**self.sprite.env, "BOT_TOKEN": "local-session", "BOT_GATEWAY_URL": "http://127.0.0.1:1234"},
                               capture_output=True, text=True)
        self.assertEqual((child.stdout, child.stderr), ("local-session|http://127.0.0.1:1234", ""))
        node = self.sprite.bin / "node"
        node.write_text('#!/bin/sh\nprintf "%s|%s|%s|%s" "$PWD" "$BOT_TOKEN" "$CLAUDE_CODE_OAUTH_TOKEN" "$*"\n')
        box = subprocess.run([str(h / ".agents" / "box" / "run")], env={"PATH": "/usr/bin:/bin"}, capture_output=True, text=True)
        main = h / ".agents" / "skit" / "source" / "services" / "box" / "src" / "main.ts"
        self.assertEqual(box.stdout, f"{h / 'blog'}|{BOT}||{main} run")

    def files(self):
        h = self.sprite.home
        return {str(p.relative_to(h)): p.read_bytes() for p in h.rglob("*")
                if p.is_file() and ".git" not in p.relative_to(h).parts}


class Template(Harness):
    TGUEST = [*SSH, "bot-template--default--acme@sprites.dev"]

    def tstep(self, *words):
        return [*self.TGUEST, shlex.join(["python3", "-I", "/tmp/sprites-remote.py", *words])]

    def build(self, plane, *extra, options=()):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = template.main(["--org", "acme", *extra, "build", *options], runner=plane, home=self.home, say=self.said.append)
        return code, "\n".join(self.said), err.getvalue()

    def test_a_fresh_build_holds_no_secret_parks_the_box_and_checkpoints_the_next_number(self):
        plane = TemplatePlane(checkpoints=["t1", "t2", "before-upgrade"])
        code, out, err = self.build(plane)
        self.assertEqual((code, err), (0, ""))
        urls = project.endpoints(project.WORKERS)
        self.assertEqual(plane.calls, [
            (control("sprite get bot-template"), None),
            (control(f"sprite create bot-template --input-json '{TEMPLATE_JSON}'"), None),
            (control("sprite get bot-template"), None),
            (control("sprite keep-awake bot-template --for 30m"), None),
            ([*SCP, str(SPRITES / "remote.py"), "bot-template--default--acme@sprites.dev:/tmp/sprites-remote.py"], None),
            (self.tstep("keep"), None),
            (self.tstep("claude", "--tools", urls["tools"]), None),
            ([*self.TGUEST, shlex.join(["sh", "-c", template.SKIT_UNINSTALL])], None),
            ([*SCP, str(ROOT / "install.py"), "bot-template--default--acme@sprites.dev:/tmp/bot-install.py"], None),
            ([*self.TGUEST, shlex.join(["python3", "-I", "/tmp/bot-install.py", "--agent", "claude", "--no-instructions", "--ref", "main"])], None),
            ([*self.TGUEST, shlex.join(["sh", "-c", project.SKIT_UPDATE])], None),
            (self.tstep("env", "--gateway", urls["gateway"], "--telemetry", urls["telemetry"]), None),
            (self.tstep("screen"), None),
            (self.tstep("box", "--sprite", "bot-template", "--url", "https://http--bot-template--default--acme.sprites.app",
                        "--project", "template", "--dir-name", "work", "--desk", urls["desk"], "--tools", urls["tools"],
                        "--telemetry", urls["telemetry"], "--gateway", urls["gateway"], "--doorbell-port", "8080",
                        "--daily-skills-update", "--codex-version", template.CODEX_VERSION), None),
            (self.tstep("park"), None),
            (self.tstep("check", "--user", "sprite", "--parked", "--plain"), None),
            (control("checkpoint list bot-template"), None),
            (control("checkpoint bot-template t3"), None),
        ])
        self.assertFalse(any("secret" in shlex.join(argv) for argv, _ in plane.calls))
        self.assertIn("bot-template: checkpoint t3. Set the gateway's BOT_TEMPLATE var to it and deploy the gateway", out)

    def test_a_dev_build_points_its_bots_at_the_dev_tunnel(self):
        plane = TemplatePlane(checkpoints=["t1"])
        code, out, err = self.build(plane, options=["--dev"])
        self.assertEqual((code, err), (0, ""))
        self.assertIn((control(f"sprite create bot-template-dev --input-json '{TEMPLATE_JSON}'"), None), plane.calls)
        box = next(argv for argv, _ in plane.calls if "sprites-remote.py box " in argv[-1])
        self.assertIn("bot-template-dev--default--acme@sprites.dev", box)
        self.assertIn("--codex-version " + template.CODEX_VERSION, box[-1])
        self.assertIn((control("checkpoint bot-template-dev t2"), None), plane.calls)
        self.assertFalse(any("bot-template--" in shlex.join(argv) or "bot-template " in shlex.join(argv) for argv, _ in plane.calls))
        self.assertIn(shlex.join(["--desk", "wss://dev-app.hirebucky.com/v1/box/connect", "--tools", "https://dev-tools.hirebucky.com/mcp",
                                  "--telemetry", "https://dev-telemetry.hirebucky.com/otlp/v1/logs", "--gateway", "https://dev-gateway.hirebucky.com"]),
                      shlex.join(box))
        self.assertIn("bot-template-dev: checkpoint t2. Set BOT_TEMPLATE in .dev.vars to it and restart npm run dev", out)

    def test_rebuilding_either_template_only_updates_outdated_settings(self):
        for name, options in (("bot-template", []), ("bot-template-dev", ["--dev"])):
            with self.subTest(name=name):
                expected = {**json.loads(TEMPLATE_JSON)["config"], "ephemeral_disk": False}
                plane = TemplatePlane(existing={name}, config={**expected, "max_ram_gb": 4})
                code, _, err = self.build(plane, options=options)
                self.assertEqual((code, err), (0, ""))
                self.assertEqual(plane.sprites[name]["config"], expected)
                update = '{"config":{"max_ram_gb":8}}'
                self.assertIn((control(f"sprite update {name} --input-json '{update}'"), None), plane.calls)
                plane.calls.clear()
                code, _, err = self.build(plane, options=options)
                self.assertEqual((code, err), (0, ""))
                self.assertFalse(any("sprite update" in argv[-1] for argv, _ in plane.calls))

    def test_a_template_with_unapplied_settings_is_never_checkpointed(self):
        plane = TemplatePlane(existing={"bot-template"}, config={**json.loads(TEMPLATE_JSON)["config"], "max_ram_gb": 4})
        control_plane = plane.control
        plane.control = lambda words: (0, '{"type":"ok"}\n') if words[1] == "update" else control_plane(words)
        code, _, err = self.build(plane)
        self.assertEqual(code, 1)
        self.assertIn("did not keep the requested settings (max_ram_gb)", err)
        self.assertEqual(plane.checkpoints, [])

    def test_a_failed_step_checkpoints_nothing(self):
        plane = TemplatePlane(fail_on="check")
        code, _, err = self.build(plane)
        self.assertEqual(code, 1)
        self.assertIn("checking the Sprite failed", err)
        self.assertEqual(plane.checkpoints, [])

    def test_dry_run_runs_nothing(self):
        code, out, _ = self.build(project.DryRun(self.said.append), "--dry-run")
        self.assertEqual(code, 0)
        self.assertIn("$ ssh -T -o BatchMode=yes acme@sprites.dev 'checkpoint bot-template t1'", out)
        self.assertNotIn("Set the gateway's", out)


class Idle(unittest.TestCase):
    def test_the_box_hangs_up_before_the_sprite_suspends(self):
        self.assertLess(remote.HOLD["graceS"] * 1000, project.IDLE["idle_timeout_ms"])


class RemoteSteps(unittest.TestCase):
    """Each remote step alone, for the edges the end-to-end run does not reach."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.sprite = Sprite(pathlib.Path(tmp.name).resolve())

    def listening(self, port=0):
        """A port where something answers HTTP, as the box does."""
        server = http.server.HTTPServer(("127.0.0.1", port), QuietHandler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.servers = {**getattr(self, "servers", {}), server.server_address[1]: server}
        return server.server_address[1]

    def step(self, *args, stdin_text=None, env=None):
        r = subprocess.run([sys.executable, str(SPRITES / "remote.py"), *args], input=stdin_text, env={**self.sprite.env, **(env or {})},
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

    def test_claude_on_a_sprite_without_the_images_configuration(self):
        code, out, _ = self.step("claude", "--tools", "https://t/mcp")
        self.assertEqual(code, 0)
        self.assertEqual(out, "claude: settings and the tools MCP server written\n")
        self.assertFalse((self.sprite.home / ".claude.image").exists())
        self.assertEqual(json.loads((self.sprite.home / ".claude" / "settings.json").read_text()),
                         {"permissions": {"defaultMode": "bypassPermissions"}, "attribution": {"commit": "", "pr": ""}})

    def test_claude_and_bot_turn_off_the_co_author_line_and_commit_as_the_owner(self):
        code, out, _ = self.step("claude", "--tools", "https://t/mcp", "--git-name", "cychien", "--git-email", "c@example.com")
        self.assertEqual(code, 0)
        self.assertIn("git: commits as cychien <c@example.com>", out.splitlines())
        gitconfig = (self.sprite.home / ".gitconfig").read_text()
        self.assertIn("name = cychien", gitconfig)
        self.assertIn("email = c@example.com", gitconfig)
        settings = self.sprite.home / ".claude" / "settings.json"
        settings.write_text(json.dumps({"hooks": {"Stop": []}}))
        self.bot_config()
        self.fake_skit(0)
        given = {"BOT_TOKEN": "bot-t", "CLAUDE_CODE_OAUTH_TOKEN": "sk-ant-oat", "BOT_GIT_NAME": "owner", "BOT_GIT_EMAIL": "o@example.com"}
        code, out, _ = self.step("bot", "--sprite", "bot-garden", "--url", "https://u", "--project", "garden", env=given)
        self.assertEqual(code, 0)
        self.assertIn("git: commits as owner <o@example.com>", out.splitlines())
        self.assertEqual(json.loads(settings.read_text()), {"hooks": {"Stop": []}, "attribution": {"commit": "", "pr": ""}})
        self.assertIn("name = owner", (self.sprite.home / ".gitconfig").read_text())

    def test_claude_keeps_an_earlier_backup(self):
        (self.sprite.home / ".claude.image").mkdir()
        self.sprite.images_preinstalled_claude()
        code, out, _ = self.step("claude", "--tools", "https://t/mcp")
        self.assertEqual(code, 0)
        self.assertEqual(out.splitlines()[0], f"claude: the image's configuration moved to {self.sprite.home / '.claude.image-2'}")
        self.assertTrue((self.sprite.home / ".claude.image-2" / ".claude" / "settings.json").is_file())
        self.assertEqual(list((self.sprite.home / ".claude.image").iterdir()), [])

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

    def bot_config(self):
        config = self.sprite.home / ".agents" / "box" / "config.json"
        config.parent.mkdir(parents=True)
        config.write_text(json.dumps({"sprite": "bot-template", "url": "https://http--bot-template--default--acme.sprites.app",
                                      "project": {"name": "template", "dir": str(self.sprite.home / "work")},
                                      "desk": "wss://d", "hold": {"graceS": 60}}))
        return config

    def fake_skit(self, code):
        """A skit whose `update` records itself and exits with `code`."""
        skit = self.sprite.home / ".agents" / "skit" / "source" / "skit" / "skit.py"
        skit.parent.mkdir(parents=True, exist_ok=True)
        log = self.sprite.home / "skit-calls"
        skit.write_text(f"import sys\nopen({str(log)!r}, 'a').write(' '.join(sys.argv[1:]) + '\\n')\n"
                        f"print('fetch failed', file=sys.stderr)\nsys.exit({code})\n")
        return log

    def test_bot_brings_the_forks_skills_to_the_newest_before_its_box_starts(self):
        self.bot_config()
        calls = self.fake_skit(0)
        stamp = self.sprite.home / ".agents" / "sprites" / "skills-updated"
        args = ["bot", "--sprite", "bot-garden", "--url", "https://u", "--project", "garden"]
        given = {"BOT_TOKEN": "bot-t"}
        self.assertEqual(self.step(*args, env=given), (0, "bot: garden on bot-garden, the box started\n", ""))
        self.assertEqual(calls.read_text(), "update\n")
        self.assertTrue(stamp.is_file())

        self.fake_skit(1)
        self.assertEqual(self.step(*args, env=given), (0, "bot: garden on bot-garden, the box started\n",
                                                       "bot: the skills stay at the template's until the box updates them: fetch failed\n"))
        self.assertFalse(stamp.exists())
        self.assertEqual([c[1:] for c in self.sprite.services_calls()], [["stop", "http"], ["start", "http"]] * 2)

    def test_bot_names_the_fork_in_the_box_config_and_starts_its_box(self):
        config = self.bot_config()
        self.fake_skit(0)
        args = ["bot", "--sprite", "bot-garden", "--url", "https://http--bot-garden--default--acme.sprites.app", "--project", "garden"]
        given = {"BOT_TOKEN": "bot-t", "CLAUDE_CODE_OAUTH_TOKEN": "sk-ant-oat", "BOT_JOB": " Keep the garden fresh.\n"}
        # A gateway from before either change passes the Claude token and the job; the fork keeps neither: the job
        # reaches the bot in its profile.
        self.assertEqual(self.step(*args, env=given), (0, "bot: garden on bot-garden, the box started\n", ""))
        secrets = self.sprite.home / ".agents" / "secrets"
        self.assertEqual(oct(secrets.stat().st_mode & 0o777), "0o700")
        self.assertEqual({f.name: (f.read_text(), oct(f.stat().st_mode & 0o777)) for f in secrets.iterdir()},
                         {"BOT_TOKEN": ("bot-t\n", "0o600")})
        self.assertEqual(list((self.sprite.home / "work").iterdir()), [])
        self.assertEqual(json.loads(config.read_text()), {
            "sprite": "bot-garden", "url": "https://http--bot-garden--default--acme.sprites.app",
            "project": {"name": "garden", "dir": str(self.sprite.home / "work")}, "desk": "wss://d", "hold": {"graceS": 60}})
        self.assertTrue((self.sprite.home / "work").is_dir())
        self.assertEqual([c[1:] for c in self.sprite.services_calls()], [["stop", "http"], ["start", "http"]])
        self.assertEqual(self.step(*args, env=given)[0], 0)

    def test_bot_refuses_a_fork_without_its_secrets_and_starts_nothing(self):
        self.bot_config()
        code, _, err = self.step("bot", "--sprite", "bot-garden", "--url", "https://u", "--project", "garden",
                                 env={"CLAUDE_CODE_OAUTH_TOKEN": "sk-ant-oat"})
        self.assertEqual((code, err), (1, "remote.py bot: BOT_TOKEN must be one line in this step's environment\n"))
        self.assertEqual(self.sprite.services_calls(), [])

    def moved_sprite(self):
        """A Sprite provisioned before the model proxy: its box on subscription, the Claude token in its env.sh."""
        config = self.bot_config()
        config.write_text(json.dumps({**json.loads(config.read_text()), "modelAuth": {"kind": "subscription"},
                                      "gateway": "https://gateway.hirebucky.com", "telemetry": "https://t/otlp/v1/logs"}))
        secrets = self.sprite.home / ".agents" / "secrets"
        secrets.mkdir(parents=True, exist_ok=True)
        (secrets / "BOT_TOKEN").write_text("bot-t\n")
        (secrets / "CLAUDE_CODE_OAUTH_TOKEN").write_text(OAUTH + "\n")
        (self.sprite.home / ".agents" / "env.sh").write_text(f'export CLAUDE_CODE_OAUTH_TOKEN="$(cat {secrets}/CLAUDE_CODE_OAUTH_TOKEN)"\n')
        return config, secrets

    def test_gateway_moves_a_running_sprite_off_its_claude_token_after_its_box_can_run_there(self):
        config, secrets = self.moved_sprite()
        self.sprite.commit_box("")
        machineauth = self.sprite.home / ".agents" / "skit" / "source" / "services" / "box" / "src" / "machineauth.ts"
        machineauth.write_text("")
        self.assertEqual(self.step("gateway"), (0, "env: %s and 2 shell profiles\ngateway: Claude Code reaches its model through "
                                                   "the gateway; no Claude token is on this Sprite\n" % (self.sprite.home / ".agents" / "env.sh"), ""))
        self.assertEqual(json.loads(config.read_text())["modelAuth"], {"kind": "gateway"})
        self.assertEqual(sorted(p.name for p in secrets.iterdir()), ["BOT_TOKEN"])
        env_sh = (self.sprite.home / ".agents" / "env.sh").read_text()
        self.assertNotIn("CLAUDE_CODE_OAUTH_TOKEN", env_sh)
        self.assertIn("export BOT_GATEWAY_URL=https://gateway.hirebucky.com", env_sh)
        self.assertEqual([c[1:] for c in self.sprite.services_calls()], [["stop", "http"], ["start", "http"]])
        self.assertEqual(self.step("gateway")[0], 0)

    def test_gateway_leaves_a_sprite_alone_while_its_box_cannot_run_on_the_gateway(self):
        config, secrets = self.moved_sprite()
        calls = self.fake_skit(0)
        code, _, err = self.step("gateway")
        self.assertEqual((code, err), (1, "remote.py gateway: the box in this checkout cannot run on the gateway yet: update "
                                          "skit to a commit that has it\n"))
        self.assertEqual(calls.read_text(), "update\n")
        self.assertEqual(json.loads(config.read_text())["modelAuth"], {"kind": "subscription"})
        self.assertTrue((secrets / "CLAUDE_CODE_OAUTH_TOKEN").exists())
        self.assertEqual(self.sprite.services_calls(), [])

    def test_bot_refuses_a_sprite_that_was_not_forked_from_the_template(self):
        code, _, err = self.step("bot", "--sprite", "bot-garden", "--url", "https://u", "--project", "garden")
        self.assertEqual(code, 1)
        self.assertIn("this Sprite was not forked from the bot template", err)
        self.assertEqual(self.sprite.services_calls(), [])

    def test_keep_copies_the_steps_where_the_gateway_runs_them_and_park_stops_the_box(self):
        self.assertEqual(self.step("keep")[0], 0)
        self.assertEqual((self.sprite.home / ".agents" / "sprites" / "remote.py").read_text(), (SPRITES / "remote.py").read_text())
        self.assertEqual(self.step("park"), (0, "park: the box is stopped\n", ""))
        self.assertEqual([c[1:] for c in self.sprite.services_calls()], [["stop", "http"]])

    def test_a_bots_box_updates_its_skills_at_most_once_a_day_in_the_background(self):
        self.sprite.commit_box("")
        port = str(self.listening())
        self.assertEqual(self.step("box", "--sprite", "bot-template", "--url", URL, "--project", "template", "--dir-name",
                                   "work", "--desk", "wss://d", "--tools", "https://t", "--telemetry", "https://o",
                                   "--gateway", "https://g", "--doorbell-port", port, "--daily-skills-update")[0], 0)
        wrapper = (self.sprite.home / ".agents" / "box" / "run").read_text()
        stamp = self.sprite.home / ".agents" / "sprites" / "skills-updated"
        self.assertIn(f"[ -n \"$(find {stamp} -mmin -1440 2>/dev/null)\" ] || (python3 ", wrapper)
        self.assertIn(f"update >/dev/null 2>&1 && touch {stamp}) &\n", wrapper)
        self.assertTrue(stamp.is_file())
        self.assertTrue((self.sprite.home / "work").is_dir())

    def test_template_forks_use_the_verified_codex_even_with_an_older_one_on_path(self):
        source = self.managed_checkout()
        self.sprite.tool("node", f'#!/bin/sh\nexec {shlex.quote(shutil.which("node"))} "$@"\n')
        self.sprite.tool("codex", "#!/bin/sh\nexit 1\n")
        (source / "scripts").mkdir()
        (source / "scripts/release-runtime.mjs").write_text(
            'export async function pinCli(id, version) { return { version, digest: id + "-" + version }; }\n')
        installer = "services/box/src/runtime/artifacts.ts"
        (source / installer).symlink_to(ROOT / installer)
        folder = self.sprite.home / ".agents/box"
        binary = folder / "runtime/baseline" / f"codex-codex-{template.CODEX_VERSION}" / "codex"
        binary.parent.mkdir(parents=True)
        binary.write_text("#!/bin/sh\n")
        args = ("box", "--sprite", "bot-template", "--url", URL, "--project", "template", "--dir-name", "work",
                "--desk", "wss://d", "--tools", "https://t", "--telemetry", "https://o", "--gateway", "https://g",
                "--doorbell-port", "8080", "--codex-version", template.CODEX_VERSION)
        self.assertEqual(self.step(*args)[0], 1)
        self.assertFalse((folder / "config.json").exists())
        self.assertEqual(self.sprite.services_calls(), [])

        binary.chmod(0o755)
        self.assertEqual(self.step(*args), (0, "service http: created\n", ""))
        self.fake_skit(0)
        self.assertEqual(self.step("bot", "--sprite", "bot-garden", "--url", URL, "--project", "garden", env={"BOT_TOKEN": BOT})[0], 0)
        self.assertEqual(json.loads((folder / "config.json").read_text())["codex"], str(binary))

    def test_box_needs_the_skills_checkout_to_hold_it(self):
        args = ["box", "--sprite", "project-blog", "--url", URL, "--project", "blog", "--dir-name", "blog", "--desk",
                "wss://d", "--tools", "https://t", "--telemetry", "https://o", "--gateway", "https://g", "--doorbell-port", "8080"]
        main = self.sprite.home / ".agents" / "skit" / "source" / "services" / "box" / "src" / "main.ts"
        self.assertEqual(self.step(*args), (1, "", f"remote.py box: {main} is missing: the checkout has no box; "
                                                   "pick a ref that has it with --ref\n"))
        self.assertEqual(self.sprite.services_calls(), [])

    def test_box_restarts_when_what_it_reads_at_start_changes_and_is_replaced_when_its_definition_does(self):
        self.sprite.commit_box("")

        first, second = str(self.listening()), str(self.listening())

        def box(port=first, desk="wss://d"):
            return self.step("box", "--sprite", "project-blog", "--url", URL, "--project", "blog", "--dir-name", "blog",
                             "--desk", desk, "--tools", "https://t", "--telemetry", "https://o", "--gateway", "https://g",
                             "--doorbell-port", port)

        outputs = [box(), box()]
        self.step("secret", "BOT_TOKEN", stdin_text="rotated\n")
        outputs += [box(), box(desk="wss://other"), box(port=second)]
        self.assertEqual([o[1] for o in outputs], ["service http: created\n", "service http: unchanged\n",
                                                   "service http: restarted\n", "service http: restarted\n",
                                                   "service http: replaced\n"])
        self.assertEqual([c[1] for c in self.sprite.services_calls()],
                         ["get", "create", "get", "get", "restart", "get", "restart", "get", "create"])
        self.assertEqual(self.step("secret", "BOT_TOKEN", stdin_text="rotated\n")[0], 0)
        self.assertEqual(box(port=second)[1], "service http: unchanged\n")
        remote_runner_json = self.sprite.home / ".agents" / "land" / "runner.json"
        remote_runner_json.parent.mkdir(parents=True)
        remote_runner_json.write_text('{"relay": "https://r", "repos": {"o/blog": "/b"}}')
        self.assertEqual(box(port=second)[1], "service http: restarted\n")

    def test_box_restarts_when_the_skills_checkout_moves_to_a_commit_that_changes_only_its_code(self):
        self.sprite.commit_box("")

        port = str(self.listening())

        def box():
            return self.step("box", "--sprite", "project-blog", "--url", URL, "--project", "blog", "--dir-name", "blog",
                             "--desk", "wss://d", "--tools", "https://t", "--telemetry", "https://o", "--gateway",
                             "https://g", "--doorbell-port", port)

        config = self.sprite.home / ".agents" / "box" / "config.json"
        self.assertEqual(box(), (0, "service http: created\n", ""))
        written = config.read_text()
        self.sprite.commit_box("console.log('new box')\n")
        self.assertEqual(box(), (0, "service http: restarted\n", ""))
        self.assertEqual(config.read_text(), written)
        self.assertEqual(box(), (0, "service http: unchanged\n", ""))
        self.assertEqual([c[1] for c in self.sprite.services_calls()], ["get", "create", "get", "restart", "get"])

    def managed_checkout(self):
        source = self.sprite.home / ".agents/skit/source"
        for name in ("services/box/package.json", "services/chat/src/wire.ts", remote.LAUNCHER,
                     "services/sprites/remote.py", "abilities/coding/skills/feature/SKILL.md"):
            path = source / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("snapshot")
        self.sprite.commit_box("new")
        return source

    def test_rebuilding_a_template_replaces_the_launcher_and_box_before_checkpointing(self):
        source = self.managed_checkout()
        args = ("box", "--sprite", "bot-template", "--url", URL, "--project", "template", "--dir-name", "work",
                "--desk", "wss://d", "--tools", "https://t", "--telemetry", "https://o", "--gateway", "https://g",
                "--doorbell-port", str(self.listening()))
        self.assertEqual(self.step(*args)[0], 0)
        base = self.sprite.home / ".agents/box/runtime/base"
        state = base.parent / "state.json"
        state.write_text('{"active": {"box": "previous"}}')
        (source / remote.LAUNCHER).write_text("new launcher")
        self.sprite.commit_box("next")
        self.assertEqual(self.step(*args)[0], 0)
        self.assertEqual((base / remote.LAUNCHER).read_text(), "new launcher")
        self.assertEqual((base / "services/box/src/main.ts").read_text(), "next")
        commit = subprocess.check_output(["git", "-C", str(source), "rev-parse", "HEAD"], text=True)
        self.assertEqual((base / "commit").read_text(), commit)
        self.assertFalse(state.exists())

    def test_a_fresh_service_installs_the_launcher_and_keeps_the_box_on_its_original_commit(self):
        source = self.managed_checkout()
        args = ("box", "--sprite", "project-blog", "--url", URL, "--project", "blog", "--dir-name", "blog",
                "--desk", "wss://d", "--tools", "https://t", "--telemetry", "https://o", "--gateway",
                "https://g", "--doorbell-port", str(self.listening()))
        self.assertEqual(self.step(*args), (0, "service http: created\n", ""))
        folder = self.sprite.home / ".agents/box"
        self.assertIn(f"BOX_LIBRARY_ROOT={source}", (folder / "run").read_text())
        self.assertIn("runtime/base/" + remote.LAUNCHER, (folder / "run").read_text())
        self.assertEqual((folder / "runtime/base/abilities/coding/skills/feature/SKILL.md").read_text(), "snapshot")
        self.sprite.commit_box("unpublished")
        self.assertEqual(self.step(*args), (0, "service http: unchanged\n", ""))
        self.assertEqual((folder / "runtime/base/services/box/src/main.ts").read_text(), "new")

    def test_managed_box_keeps_its_snapshot_across_skill_updates_and_migrates_without_restart(self):
        self.sprite.commit_box("old")
        port = str(self.listening())
        args = ("box", "--sprite", "project-blog", "--url", URL, "--project", "blog", "--dir-name", "blog",
                "--desk", "wss://d", "--tools", "https://t", "--telemetry", "https://o", "--gateway",
                "https://g", "--doorbell-port", port)
        self.assertEqual(self.step(*args), (0, "service http: created\n", ""))
        agents = self.sprite.home / ".agents"
        source = self.managed_checkout()
        git = ["git", "-C", str(source)]
        commit = subprocess.check_output([*git, "rev-parse", "HEAD"], text=True).strip()
        archive = subprocess.check_output([*git, "archive", commit, *remote.RUNTIME_FILES])

        def adopt():
            return subprocess.run([sys.executable, str(SPRITES / "remote.py"), "runtime", commit],
                                  input=archive, env=self.sprite.env, cwd=self.sprite.home, capture_output=True)
        self.assertIn(b"installed for the next service start", adopt().stdout)
        self.assertIn(b"already installed", adopt().stdout)
        self.assertIn("runtime/base/", (agents / "box/run").read_text())
        self.assertIn("src/main.ts run", (agents / "box/run.before-runtime").read_text())
        self.assertEqual([c[1] for c in self.sprite.services_calls()], ["get", "create"])
        self.assertEqual(self.step(*args)[0], 0)
        self.sprite.commit_box("unpublished")
        self.assertEqual(self.step(*args), (0, "service http: unchanged\n", ""))
        self.assertEqual((agents / "box/runtime/base/services/box/src/main.ts").read_text(), "new")

    def test_a_restart_that_failed_is_done_by_the_next_run(self):
        self.sprite.commit_box("")
        fail = self.sprite.state / "fail"

        port = str(self.listening())

        def box():
            return self.step("box", "--sprite", "project-blog", "--url", URL, "--project", "blog", "--dir-name", "blog",
                             "--desk", "wss://d", "--tools", "https://t", "--telemetry", "https://o", "--gateway",
                             "https://g", "--doorbell-port", port)

        self.assertEqual(box()[0], 0)
        self.step("secret", "BOT_TOKEN", stdin_text="rotated\n")
        fail.write_text("restart")
        self.assertEqual(box(), (1, "", "remote.py box: sprite-env services restart http exited 1: sprite-env: bridge "
                                        "request failed status=500 body=restart failed\n"))
        fail.unlink()
        self.assertEqual(box(), (0, "service http: restarted\n", ""))
        self.assertEqual(box(), (0, "service http: unchanged\n", ""))

    def test_a_box_that_does_not_answer_is_restarted_and_named_by_check(self):
        self.sprite.commit_box("")
        port = self.listening()
        args = ["box", "--sprite", "project-blog", "--url", URL, "--project", "blog", "--dir-name", "blog", "--desk",
                "wss://d", "--tools", "https://t", "--telemetry", "https://o", "--gateway", "https://g", "--doorbell-port",
                str(port)]
        self.assertEqual(self.step(*args)[1], "service http: created\n")
        self.assertEqual(self.step(*args)[1], "service http: unchanged\n")
        self.assertNotIn("service http", self.step("check", "--user", "sprite")[1])
        self.servers[port].shutdown()
        self.servers[port].server_close()
        self.assertEqual(self.step(*args), (0, "service http: restarted, as it did not answer\n", ""))
        self.assertIn(f"check: service http (the box) does not answer on port {port}\n",
                      self.step("check", "--user", "sprite")[1])
        self.assertEqual([c[1] for c in self.sprite.services_calls()], ["get", "create", "get", "list", "get", "restart", "list"])
        self.listening(port)
        self.assertEqual(self.step(*args)[1], "service http: unchanged\n")

    @unittest.skipUnless(shutil.which("node"), "node is not installed")
    def test_the_box_reads_the_configuration_this_step_writes(self):
        self.sprite.commit_box("")
        code, _, err = self.step("box", "--sprite", "project-blog", "--url", URL, "--project", "blog", "--dir-name",
                                 "blog", "--desk", "wss://app.hirebucky.com/v1/box/connect", "--tools",
                                 "https://tools.a.workers.dev/mcp", "--telemetry", "https://telemetry.a.workers.dev/otlp/v1/logs",
                                 "--gateway", "https://gateway.hirebucky.com", "--doorbell-port", "8080")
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
            "desk": "wss://app.hirebucky.com/v1/box/connect", "modelAuth": {"kind": "gateway"},
            "hold": {"graceS": 60, "processGraceS": 21600, "doorbellPort": 8080, "stuckS": 1800},
            "runnerJson": str(self.sprite.home / ".agents" / "land" / "runner.json"),
        })

    def test_preview_makes_its_user_and_folders_once(self):
        self.sprite.commit_box("")
        self.assertEqual(self.step("preview"), (0, "", ""))
        self.assertEqual(self.step("preview"), (0, "", ""))
        calls = [json.loads(line) for line in (self.sprite.state / "sudo.jsonl").read_text().splitlines()]
        self.assertEqual([c for c in calls if c[0] == "useradd"], [
            ["useradd", "--system", "--user-group", "--home-dir", "/srv/preview", "--no-create-home", "--shell",
             "/usr/sbin/nologin", "preview"]])
        self.assertIn(["install", "-d", "-m", "750", "-o", "preview", "-g", "preview", "/srv/preview"], calls)
        self.assertIn(["install", "-d", "-m", "755", "-o", "root", "-g", "root", "/run/preview-runtime"], calls)
        self.assertEqual((self.sprite.home / ".agents" / "preview").stat().st_mode & 0o777, 0o700)
        tools = "/opt/preview/tools"
        env = ["env", "PATH=/usr/local/share/mise/installs/node/26/bin:/usr/bin:/bin", f"PLAYWRIGHT_BROWSERS_PATH={tools}/browsers",
               f"npm_config_cache={tools}/.npm"]
        self.assertEqual([c for c in calls if c[0] != "test" and (c[0] in ("env", "touch") or tools in c[-1])], [
            ["install", "-d", "-m", "755", "-o", "root", "-g", "root", tools],
            [*env, "npm", "install", "--prefix", tools, "--no-audit", "--no-fund", "playwright@1.66.0"],
            [*env, f"{tools}/node_modules/.bin/playwright", "install", "--with-deps", "chromium"],
            ["rm", "-rf", f"{tools}/.npm"],
            ["touch", f"{tools}/.playwright-1.66.0"],
        ])
        self.assertEqual([c for c in calls if c[0] == "test"], [["test", "-e", f"{tools}/.playwright-1.66.0"]] * 2)

    def test_preview_removed_takes_its_previews_user_and_folders_away_and_off_a_sprite_does_nothing(self):
        self.sprite.commit_box("")
        self.assertEqual(self.step("preview")[0], 0)
        jail = str(self.sprite.home / ".agents" / "skit" / "source" / "services" / "box" / "src" / "preview" / "jail.sh")
        services = json.loads((self.sprite.state / "services.json").read_text()) if (self.sprite.state / "services.json").exists() else {
            "http": {"endpoint": {"port": 8080}, "process": {"argv": ["box"]}, "exposure": "authenticated"}}
        services["blog-pr-1"] = {"endpoint": {"port": 4100}, "process": {"argv": ["sudo", jail, "blog-pr-1", "4100"]}, "exposure": "public"}
        (self.sprite.state / "services.json").write_text(json.dumps(services))
        (self.sprite.state / "sudo.jsonl").unlink()
        self.assertEqual(self.step("preview", "--remove"), (0, "", ""))
        self.assertEqual(self.step("preview", "--remove"), (0, "", ""))
        self.assertEqual(sorted(json.loads((self.sprite.state / "services.json").read_text())), ["http"])
        calls = [json.loads(line) for line in (self.sprite.state / "sudo.jsonl").read_text().splitlines()]
        gone = ["rm", "-rf", "/srv/preview", "/run/preview-runtime", "/opt/preview/tools"]
        self.assertEqual(calls, [["userdel", "preview"], gone, gone])
        self.assertFalse((self.sprite.home / ".agents" / "preview").exists())
        (self.sprite.bin / "sprite-env").unlink()
        self.assertEqual(self.step("preview"), (0, "previews: not a Sprite, so there is nothing to prepare\n", ""))

    def test_a_template_cannot_be_checkpointed_with_a_machine_identity(self):
        token = self.sprite.home / ".agents/secrets/BOT_TOKEN"
        token.parent.mkdir(parents=True, exist_ok=True)
        token.write_text("fixture")
        _, out, _ = self.step("check", "--user", "sprite", "--parked", "--plain")
        self.assertIn("the template still has a machine identity", out)

    def test_check_of_a_plain_machine_wants_no_hooks(self):
        settings = self.sprite.home / ".claude" / "settings.json"
        settings.parent.mkdir(parents=True, exist_ok=True)
        settings.write_text(json.dumps({"hooks": {"Stop": []}}))
        self.assertIn(f"check: {settings} registers hooks on a plain machine\n", self.step("check", "--user", "sprite", "--plain")[1])
        settings.write_text(json.dumps({}))
        self.assertNotIn("hooks", self.step("check", "--user", "sprite", "--plain")[1])

    def test_screen_runs_the_boxs_own_installer_and_shows_why_it_failed(self):
        self.sprite.commit_box("")
        installer = self.sprite.home / ".agents" / "skit" / "source" / "services" / "box" / "src" / "desktop" / "install.sh"
        code, _, err = self.step("screen")
        self.assertEqual(code, 1)
        self.assertIn("the checkout has no screen; pick a ref that has it with --ref", err)
        installer.parent.mkdir()
        installer.write_text('echo ran >> "$HOME/installs"\n')
        self.assertEqual(self.step("screen"), (0, "screen: Chrome, its display and the fonts are installed\n", ""))
        self.assertEqual((self.sprite.home / "installs").read_text(), "ran\n")
        installer.write_text("echo 'E: Unable to locate package openbox' >&2; exit 100\n")
        code, _, err = self.step("screen")
        self.assertEqual(code, 1)
        self.assertIn("exited 100: E: Unable to locate package openbox", err)

    def test_preview_needs_a_checkout_with_the_jail(self):
        code, _, err = self.step("preview")
        self.assertEqual(code, 1)
        self.assertIn("jail.sh is not there: the skit checkout predates previews", err)

    def test_check_lets_a_preview_be_public_only_when_the_jail_starts_it(self):
        self.sprite.commit_box("")
        jail = str(self.sprite.home / ".agents" / "skit" / "source" / "services" / "box" / "src" / "preview" / "jail.sh")
        (self.sprite.state / "services.json").write_text(json.dumps({
            "http": {"endpoint": {"port": 8080, "protocol": "http"}, "process": {"argv": ["box"]}, "exposure": "authenticated"},
            "blog-pr-1": {"endpoint": {"port": 4100}, "process": {"argv": ["sudo", jail, "blog-pr-1", "4100"]}, "exposure": "public"},
            "blog-pr-2": {"endpoint": {"port": 4102}, "process": {"argv": ["sudo", jail, "blog-pr-9", "4102"]}, "exposure": "public"},
            "blog-pr-4": {"endpoint": {"port": 8080}, "process": {"argv": ["sudo", jail, "blog-pr-4", "4106"]}, "exposure": "public"},
            "blog-pr-3-a--b": {"endpoint": {"port": 4104}, "process": {"argv": ["sudo", jail, "blog-pr-3-a--b", "4104"]}, "exposure": "public"}}))
        _, out, _ = self.step("check", "--user", "sprite")
        problems = [line for line in out.splitlines() if "blog-pr" in line]
        self.assertEqual(problems, ["check: service blog-pr-2 is not ours", "check: service blog-pr-2 is not private (exposure public)",
                                    "check: service blog-pr-3-a--b is not ours", "check: service blog-pr-3-a--b is not private (exposure public)",
                                    "check: service blog-pr-4 is not ours", "check: service blog-pr-4 is not private (exposure public)"])

    def test_check_names_every_problem(self):
        h = self.sprite.home
        self.sprite.images_preinstalled_claude()
        (self.sprite.state / "services.json").write_text(json.dumps({
            "http": {"endpoint": {"port": 8080, "protocol": "http"}, "exposure": "public"},
            "blog-pr-1": {"endpoint": {"port": 4000, "protocol": "http"}, "process": {"argv": ["x"]},
                          "exposure": "authenticated"}}))
        code, out, err = self.step("check", "--user", "root")
        self.assertEqual(code, 1)
        self.assertEqual(out, "".join(f"check: {p}\n" for p in [
            "runs as sprite, the SSH entry logs in as root",
            f"{h / '.claude' / 'settings.json'} lets Claude Code add its co-author line to commits",
            f"{h / '.claude' / 'settings.json'} registers no hooks",
            "the tools MCP server is missing",
            "service http (the box) is missing",
            "service blog-pr-1 is not ours",
            "service http is not private (exposure public)",
        ]))
        self.assertEqual(err, "remote.py check: 7 problems\n")
        self.sprite.tool("sprite-env", "#!/bin/sh\necho 'permission denied' >&2\nexit 1\n")
        self.assertIn("check: the guest API does not answer: permission denied\n", self.step("check", "--user", "sprite")[1])


if __name__ == "__main__":
    unittest.main()
