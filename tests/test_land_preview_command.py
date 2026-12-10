"""land.py preview: the state it prints, the agent `enable` starts, and `keys`."""
import io
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import time
import types
import unittest
import unittest.mock

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from test_land import CONFIGURED, found  # noqa: E402
from test_land_setup_previews import WORKFLOW, blob_sha  # noqa: E402
from test_make_preview import install  # noqa: E402

import land  # noqa: E402
from land_lib import mode, model, policy, preview, preview_agent, setup  # noqa: E402

APP = json.dumps({"version": 1, "targets": [
    {"name": "app", "environment": {"STRIPE": {"test_key": "STRIPE_KEY"}, "MAIL": {"off": True}, "SECRET": {"value": "x"}}},
    {"name": "web", "environment": {"POLAR": {"off": True}}}]})


class TextGh:
    """setup.Gh's reads of files on the default branch, and its secret writes."""

    def __init__(self, files=None):
        self.files, self.secrets = files or {}, []

    def text(self, repo, path, ref):
        return self.files.get(path)

    def secret(self, repo, name, value):
        self.secrets.append((name, value))


def on(**changes):
    config = setup.with_boot_check(CONFIGURED)
    generated = install.generated()
    tree = tuple((rel, "100644", blob_sha(data)) for rel, data in generated.items())
    return found(**{"workflows": found().workflows + ((policy.PREVIEW_WORKFLOW_PATH, WORKFLOW.decode()),), "config_text": config.to_text(),
                    "ruleset": {"enforcement": "active", "rules": [{"type": "required_status_checks", "parameters": {
                        "required_status_checks": [{"context": "preview/boot", "integration_id": 15368}]}}]},
                    "secrets": frozenset({"PREVIEW_FLY_TOKEN"}), "tree": tree, **changes})


class State(unittest.TestCase):
    def gh(self):
        return TextGh({".preview/app.json": APP, ".preview/control/repository.json": json.dumps({"runtime_test_keys": ["STRIPE_KEY"]})})

    def test_it_reads_on_required_secrets_keys_switched_off_and_stale(self):
        f = on()
        state = preview.read(self.gh(), f, install, None)
        self.assertEqual(state, preview.State(on=True, required=True, secrets=frozenset({"PREVIEW_FLY_TOKEN"}), keys=("STRIPE_KEY",),
                                              switched_off=(("app", "MAIL"), ("web", "POLAR")), stale=()))
        older = on(tree=tuple((p, m, "0" * 40 if p == ".preview/control/deploy.py" else sha) for p, m, sha in f.tree))
        self.assertEqual(preview.read(self.gh(), older, install, None).stale, (".preview/control/deploy.py",))
        self.assertEqual(preview.render(preview.read(self.gh(), older, install, None), older), "\n".join([
            "Previews on cychien/land-sandbox: on",
            "  - preview/boot: required",
            "  - PREVIEW_FLY_TOKEN: stored",
            "  - PREVIEW_TEST_VALUES, for STRIPE_KEY: missing; `skit land preview keys` sets them",
            "  - switched off in the preview: MAIL (app), POLAR (web)",
            "    To give one a test-mode value instead: `skit land preview update --key <VARIABLE>`",
            "  - older than this make-preview on main: .preview/control/deploy.py; `skit land preview update` brings them current"]))

    def test_off_says_how_to_turn_them_on_and_a_waiting_branch_how_to_install_it(self):
        off = found()
        self.assertEqual(preview.render(preview.read(TextGh(), off, install, None), off),
                         "Previews on cychien/land-sandbox: off\n  `skit land preview enable` starts an agent that prepares and "
                         "proves them, then installs them.")
        waiting = preview.State(False, False, None, (), (), (), waiting="previews")
        self.assertIn("previews is proved and not installed: `skit land preview enable` installs it", preview.render(waiting, off))
        self.assertIn("previews is proved and not installed: `skit land preview update` installs it",
                      preview.render(preview.State(True, True, None, (), (), (), waiting="previews"), off))
        self.assertIn("required; `skit land setup` requires it", preview.render(preview.State(True, False, None, (), (), ()), off))
        self.assertIn("unknown (GitHub would not list the secrets)", preview.render(preview.State(True, True, None, (), (), ()), off))

    def test_the_previews_organization_is_the_one_named_for_previews(self):
        self.assertEqual(preview.preview_org({"bot-979": "bot", "personal": "Me", "preview-230": "preview"}), "preview-230")
        self.assertIsNone(preview.preview_org({"a": "previews one", "b-preview": "x"}))
        self.assertIsNone(preview.preview_org({}))
        listed = lambda argv, **kw: subprocess.CompletedProcess(argv, 0, '{"preview-230": "preview"}', "")
        self.assertEqual(preview.fly_orgs(listed), {"preview-230": "preview"})
        self.assertEqual(preview.fly_orgs(lambda argv, **kw: subprocess.CompletedProcess(argv, 1, "", "no")), {})


class FakeAgent:
    """A Popen stand-in whose stdout is the stream-json a claude -p run prints."""

    def __init__(self, lines, code=0):
        self.stdout, self.code, self.pid, self.argv, self.kwargs = io.StringIO("".join(json.dumps(x) + "\n" for x in lines)), code, 4242, None, None

    def __call__(self, argv, **kwargs):
        self.argv, self.kwargs = argv, kwargs
        return self

    def wait(self, timeout=None):
        return self.code


class Agent(unittest.TestCase):
    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp())
        self.root = self.tmp / "site"
        origin = self.tmp / "origin.git"
        subprocess.run(["git", "init", "-q", "--bare", "-b", "main", str(origin)], check=True)
        subprocess.run(["git", "clone", "-q", str(origin), str(self.root)], check=True, capture_output=True)
        for args in (["commit", "-q", "--allow-empty", "-m", "first"], ["push", "-q", "origin", "main"]):
            subprocess.run(["git", "-C", str(self.root), "-c", "user.name=x", "-c", "user.email=x@x", *args], check=True)
        for name, value in (("LAND_PREVIEWS_HOME", self.tmp / "previews"), ("LAND_HOME", self.tmp / "land"), ("PREVIEW_TEST_VALUES", "")):
            patched = unittest.mock.patch.dict(os.environ, {name: str(value)})
            patched.start()
            self.addCleanup(patched.stop)

    def test_the_prompt_carries_the_owners_answers_and_stops_at_the_commit(self):
        text = preview_agent.prompt(pathlib.Path("/w"), "land-previews/x", "update",
                                    preview_agent.Answers("site", "preview-230", "nrt", ("STRIPE_KEY",)))
        self.assertTrue(text.startswith("/auto /make-preview in this checkout (/w), on its branch land-previews/x."))
        for part in ("the app name prefix: site", "the Fly organization that holds previews: preview-230", "the region: nrt",
                     "give a test-mode key to the services that read STRIPE_KEY", "follow make-preview's \"Running it again\"",
                     "Never push, open a pull request, run\nland"):
            self.assertIn(part, text)
        self.assertNotIn("/land", text.replace("run\nland", ""))
        self.assertIn("run every third-party service switched off",
                      preview_agent.prompt(pathlib.Path("/w"), "b", "enable", preview_agent.Answers("s", "o", "r", ())))

    def test_it_runs_in_a_new_worktree_with_land_mode_off_and_says_what_the_agent_says(self):
        agent = FakeAgent([{"type": "system"}, {"type": "assistant", "message": {"content": [{"type": "text", "text": "Grounding the app\nmore"}]}},
                           {"type": "assistant", "message": {"content": [{"type": "tool_use", "name": "Bash"}]}},
                           {"type": "result", "result": "Proved land-previews/x at abc."}])
        said = []
        with unittest.mock.patch.dict(os.environ, {"AUTORUN_RUN": "r-1", "AUTORUN_DELEGATE": "1"}):
            outcome = preview_agent.run(self.root, model.Repo("cychien", "site"), "main", "enable",
                                        preview_agent.Answers("site", "o", "r", ("K",)), '{"K": "v"}', said.append, spawn=agent,
                                        clock=lambda: 1796900000)
        stamp = outcome.branch.split("/")[1]
        self.assertEqual(outcome.where, self.tmp / "previews" / f"cychien-site-{stamp}")
        self.assertEqual(subprocess.run(["git", "-C", str(outcome.where), "branch", "--show-current"], capture_output=True, text=True).stdout.strip(),
                         outcome.branch)
        self.assertEqual(subprocess.run(["git", "-C", str(outcome.where), "config", f"branch.{outcome.branch}.merge"], capture_output=True).returncode, 1)
        self.assertEqual((outcome.code, outcome.last), (0, "Proved land-previews/x at abc."))
        self.assertEqual(said[1:], ["agent: Grounding the app"])
        self.assertIn(f"its whole output goes to {outcome.log}", said[0])
        self.assertEqual(len(outcome.log.read_text().splitlines()), 4)
        session = agent.argv[agent.argv.index("--session-id") + 1]
        self.assertEqual(agent.argv[:2], ["claude", "-p"])
        self.assertIs(mode.load("claude", session).outcome, model.Outcome.OFF)
        env = agent.kwargs["env"]
        self.assertEqual((env.get("AUTORUN_RUN"), env.get("AUTORUN_DELEGATE"), env["PREVIEW_TEST_VALUES"]), (None, None, '{"K": "v"}'))
        self.assertEqual(env["AUTORUN_BOUNDARY_PID"], str(os.getpid()))
        self.assertEqual((agent.kwargs["cwd"], agent.kwargs["start_new_session"]), (str(outcome.where), True))
        self.assertNotIn('{"K": "v"}', " ".join(agent.argv))

    def test_ctrl_c_ends_the_agents_process_group_and_keeps_the_worktree(self):
        class Interrupted(FakeAgent):
            @property
            def stdout(self):
                raise KeyboardInterrupt

            @stdout.setter
            def stdout(self, value):
                pass
        agent, ended = Interrupted([]), []
        with unittest.mock.patch.object(preview_agent, "end", side_effect=ended.append), self.assertRaises(KeyboardInterrupt):
            preview_agent.run(self.root, model.Repo("cychien", "site"), "main", "enable", preview_agent.Answers("s", "o", "r", ()), None,
                              lambda line: None, spawn=agent)
        self.assertEqual(ended, [agent])
        self.assertEqual(len(list((self.tmp / "previews").glob("cychien-site-*/.git"))), 1)

    def test_ending_the_agent_kills_a_child_that_ignores_sigterm_after_the_agent_exits(self):
        pid_file = self.tmp / "child.pid"
        leader = subprocess.Popen([sys.executable, "-c", (
            "import subprocess, sys, time\n"
            f"child = subprocess.Popen(['sh', '-c', 'trap \"\" TERM; echo $$ > {pid_file}; while :; do sleep 1; done'])\n"
            "time.sleep(60)\n")], start_new_session=True)
        for _ in range(100):
            if pid_file.exists() and pid_file.read_text().strip():
                break
            time.sleep(0.05)
        child = int(pid_file.read_text())
        preview_agent.end(leader, grace=0.5)
        self.assertIsNotNone(leader.returncode)
        for _ in range(50):
            try:
                os.kill(child, 0)
            except ProcessLookupError:
                break
            time.sleep(0.05)
        else:
            self.fail(f"child {child} still runs")

    def test_a_test_value_the_agent_echoes_is_hidden_in_the_log_the_terminal_and_its_last_message(self):
        agent = FakeAgent([{"type": "assistant", "message": {"content": [{"type": "text", "text": "STRIPE_KEY is sk_test_12345"}]}},
                           {"type": "result", "result": "used sk_test_12345 and sk_test_1"}])
        said = []
        outcome = preview_agent.run(self.root, model.Repo("cychien", "site"), "main", "enable", preview_agent.Answers("s", "o", "r", ("K",)),
                                    '{"K": "sk_test_12345", "L": "sk_test_1"}', said.append, spawn=agent)
        self.assertEqual(said[1:], ["agent: STRIPE_KEY is [test value]"])
        self.assertEqual(outcome.last, "used [test value] and [test value]")
        self.assertNotIn("sk_test_1", outcome.log.read_text())
        mask = preview_agent.masker('{"Q": "a\\"b\\\\c", "short": "abc"}')
        self.assertEqual(mask('{"text": "a\\"b\\\\c"} and a"b\\c and abc'), '{"text": "[test value]"} and [test value] and abc')

    def test_the_log_is_the_owners_alone(self):
        agent = FakeAgent([{"type": "result", "result": "done"}])
        outcome = preview_agent.run(self.root, model.Repo("cychien", "site"), "main", "enable", preview_agent.Answers("s", "o", "r", ()), None,
                                    lambda line: None, spawn=agent)
        self.assertEqual(outcome.log.stat().st_mode & 0o777, 0o600)

    def test_an_agent_that_cannot_start_is_named(self):
        def missing(argv, **kwargs):
            raise FileNotFoundError("claude")
        with self.assertRaisesRegex(preview_agent.AgentError, "the agent could not start"):
            preview_agent.run(self.root, model.Repo("cychien", "site"), "main", "enable", preview_agent.Answers("s", "o", "r", ()), None,
                              lambda line: None, spawn=missing)


class Keys(unittest.TestCase):
    def keys(self, gh, f, typed=(), tty=True, env=None):
        typed = iter(typed)
        with unittest.mock.patch.object(land, "_secret_input", side_effect=lambda prompt: next(typed)), \
                unittest.mock.patch.dict(os.environ, env or {"PREVIEW_TEST_VALUES": ""}), \
                unittest.mock.patch("sys.stdin", types.SimpleNamespace(isatty=lambda: tty)), \
                unittest.mock.patch("sys.stdout", io.StringIO()) as out:
            if not (env or {}).get("PREVIEW_TEST_VALUES"):
                os.environ.pop("PREVIEW_TEST_VALUES", None)
            code = land._preview_keys(gh, f)
        return code, out.getvalue()

    def test_every_declared_key_is_typed_hidden_and_stored_whole(self):
        gh = TextGh({".preview/control/repository.json": json.dumps({"runtime_test_keys": ["B_KEY", "A_KEY"]})})
        code, out = self.keys(gh, on(), typed=["a", "b"])
        self.assertEqual((code, gh.secrets), (land.EXIT_OK, [("PREVIEW_TEST_VALUES", '{"A_KEY": "a", "B_KEY": "b"}')]))
        self.assertEqual(out.splitlines()[-1], "stored PREVIEW_TEST_VALUES for A_KEY, B_KEY")
        gh.secrets.clear()
        code, out = self.keys(gh, on(), typed=["a", ""])
        self.assertEqual((code, gh.secrets), (land.EXIT_USAGE, []))
        self.assertIn("no value for B_KEY; every key the previews declare needs one", out)
        code, out = self.keys(gh, on(), typed=["sk_live_a", "b"])
        self.assertEqual((code, gh.secrets), (land.EXIT_USAGE, []))
        self.assertNotIn("sk_live_a", out)

    def test_no_declared_key_says_how_to_add_one(self):
        code, out = self.keys(TextGh({".preview/control/repository.json": "{}"}), on())
        self.assertEqual(code, land.EXIT_ACT)
        self.assertIn("declare no test key; `skit land preview update --key <NAME>` gives a service one", out)


if __name__ == "__main__":
    unittest.main()
