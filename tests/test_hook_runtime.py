"""The hook runtime: one registration per agent that runs every rule set installed beside it."""
import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import textwrap
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
RUNTIME_SKILL = ROOT / "skills" / "shared" / "hook-runtime"
AUTORUN_SKILL = ROOT / "skills" / "shared" / "autorun"
PRE_TOOL = {"session_id": "s1", "cwd": "/tmp", "tool_name": "Bash", "tool_input": {"command": "ls"}}


class Harness(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.base = pathlib.Path(self.tmp.name).resolve()
        self.home = self.base / "home"
        self.home.mkdir()
        self.state = self.base / "state"
        self.env = {**os.environ, "HOME": str(self.home), "HOOK_RUNTIME_HOME": str(self.state), "AUTORUN_HOME": str(self.base / "autorun"), "GATEWAY_HOME": str(self.base / "autorun" / "gateway-home"),
                    "GUARD_HOME": str(self.base / "guard"), "ORCHESTRATOR_HOME": str(self.base / "orchestrator"), "GUARD_HEADLESS": "0"}
        for k in ("HOOK_RUNTIME_DISABLE", "HOOK_RUNTIME_TRACE", "AUTORUN_RUN", "CURSOR_VERSION"):
            self.env.pop(k, None)

    def run_py(self, script, *args, stdin=""):
        return subprocess.run([sys.executable, str(script), *args], input=stdin, capture_output=True, text=True, env=self.env)

    def errors(self):
        path = self.state / "errors.log"
        return path.read_text() if path.exists() else ""


class Install(Harness):
    def setUp(self):
        super().setUp()
        self.skills = self.base / "skills"
        shutil.copytree(RUNTIME_SKILL, self.skills / "hook-runtime", ignore=shutil.ignore_patterns("__pycache__"))
        self.runtime = self.skills / "hook-runtime" / "scripts" / "hook_runtime.py"
        self.settings = self.home / ".claude" / "settings.json"

    def install(self):
        r = self.run_py(self.runtime, "install", "--agent", "claude")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        return r.stdout

    def check(self):
        return self.run_py(self.runtime, "check", "--agent", "claude")

    def test_writes_through_a_symlink_keeps_other_hooks_replaces_autorun_entries_and_is_idempotent(self):
        target = self.base / "dotfiles" / "settings.json"
        target.parent.mkdir(parents=True)
        legacy = {"hooks": [{"type": "command", "command": "python3 /old/autorun/scripts/autorun.py hook claude PreToolUse", "timeout": 30}]}
        target.write_text(json.dumps({"model": "opus", "hooks": {"SessionStart": [{"hooks": [{"type": "command", "command": "herdr"}]}],
                                                                 "PreToolUse": [legacy]}}))
        self.settings.parent.mkdir(parents=True)
        self.settings.symlink_to(target)
        self.install()
        self.install()
        self.assertTrue(self.settings.is_symlink())
        config = json.loads(target.read_text())
        self.assertEqual(config["model"], "opus")
        self.assertEqual(config["hooks"]["SessionStart"][0]["hooks"][0]["command"], "herdr")
        self.assertEqual(len(config["hooks"]["PreToolUse"]), 1)
        self.assertNotIn("autorun.py", json.dumps(config))
        self.assertIn("hook_runtime_dispatch.py claude PermissionDenied", json.dumps(config["hooks"]["PermissionDenied"]))
        self.run_py(self.runtime, "uninstall", "--agent", "claude")
        self.assertEqual(json.loads(target.read_text())["hooks"], {"SessionStart": [{"hooks": [{"type": "command", "command": "herdr"}]}]})

    def test_check_names_what_is_missing_and_passes_once_installed(self):
        r = self.check()
        self.assertEqual(r.returncode, 1)
        self.assertIn("dispatcher", r.stderr)
        self.assertIn("no PreToolUse hook", r.stderr)
        self.assertIn(f"{self.runtime} install --agent claude", r.stderr)
        self.install()
        r = self.check()
        self.assertEqual(r.returncode, 0, r.stderr)
        config = json.loads(self.settings.read_text())
        config["hooks"]["Stop"][0]["hooks"][0]["command"] = "python3 /elsewhere/autorun.py hook claude Stop"
        self.settings.write_text(json.dumps(config))
        r = self.check()
        self.assertEqual(r.returncode, 1)
        self.assertIn("the Stop hook", r.stderr)

    def test_check_fails_when_the_dispatcher_runs_another_runtime(self):
        self.install()
        other = self.base / "other" / "hook-runtime"
        shutil.copytree(self.skills / "hook-runtime", other)
        r = self.run_py(other / "scripts" / "hook_runtime.py", "check", "--agent", "claude")
        self.assertEqual(r.returncode, 1)
        self.assertIn(f"runs {self.runtime}", r.stderr)

    def test_a_removed_runtime_lets_every_call_through(self):
        self.install()
        command = json.loads(self.settings.read_text())["hooks"]["PreToolUse"][0]["hooks"][0]["command"]
        shutil.rmtree(self.skills / "hook-runtime")
        r = subprocess.run(command, shell=True, input=json.dumps(PRE_TOOL), capture_output=True, text=True, env=self.env)
        self.assertEqual((r.returncode, r.stdout, r.stderr), (0, "", ""))

    def test_moves_copilot_off_autorun_s_old_config_file(self):
        legacy = self.home / ".copilot" / "hooks" / "autorun.json"
        legacy.parent.mkdir(parents=True)
        legacy.write_text(json.dumps({"version": 1, "hooks": {"preToolUse": [{"type": "command", "bash": "python3 /x/autorun.py hook copilot preToolUse"}]}}))
        r = self.run_py(self.runtime, "install", "--agent", "copilot")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertFalse(legacy.exists())
        self.assertIn("hook_runtime_dispatch.py copilot preToolUse", (self.home / ".copilot" / "hooks" / "hook-runtime.json").read_text())
        self.assertEqual(self.run_py(self.runtime, "check", "--agent", "copilot").returncode, 0)


class RuleSets(Harness):
    def setUp(self):
        super().setUp()
        self.skills = self.base / "skills"
        shutil.copytree(RUNTIME_SKILL, self.skills / "hook-runtime", ignore=shutil.ignore_patterns("__pycache__"))
        self.runtime = self.skills / "hook-runtime" / "scripts" / "hook_runtime.py"

    def rule_set(self, name, code):
        path = self.skills / name / "scripts" / "hook_rules.py"
        path.parent.mkdir(parents=True)
        path.write_text(textwrap.dedent(code))

    def hook(self, payload=PRE_TOOL, event="PreToolUse"):
        r = self.run_py(self.runtime, "hook", "claude", event, stdin=json.dumps(payload))
        self.assertEqual(r.returncode, 0, r.stderr)
        return json.loads(r.stdout)["hookSpecificOutput"] if r.stdout.strip() else None

    def test_with_no_rule_set_every_call_passes(self):
        self.assertIsNone(self.hook())
        self.assertIn("none installed", self.run_py(self.runtime, "rules").stdout)

    def test_the_strictest_decision_wins_and_carries_every_message_for_it(self):
        self.rule_set("alpha", 'def handle(event):\n    return "deny", "alpha says no"\n')
        self.rule_set("beta", 'def handle(event):\n    return "deny", "beta says no"\n')
        self.rule_set("gamma", 'def handle(event):\n    return "context", "gamma notes"\n')
        out = self.hook()
        self.assertEqual(out["permissionDecision"], "deny")
        self.assertEqual(out["permissionDecisionReason"], "alpha says no\n\nbeta says no")

    def test_a_broken_rule_set_is_logged_and_never_silences_the_others(self):
        self.rule_set("broken", "def handle(event):\n    raise RuntimeError('boom')\n")
        self.rule_set("no-handle", "x = 1\n")
        self.rule_set("syntax", "def handle(event)\n")
        self.rule_set("working", 'def handle(event):\n    return "deny", "still enforced"\n')
        self.assertEqual(self.hook()["permissionDecisionReason"], "still enforced")
        log = self.errors()
        self.assertIn("rule set broken on claude PreToolUse", log)
        self.assertIn("RuntimeError: boom", log)
        self.assertIn("loading rule set no-handle", log)
        self.assertIn("loading rule set syntax", log)

    def test_every_prepare_runs_before_any_handle(self):
        self.rule_set("a-reader", 'def handle(event):\n    return ("deny", f"held: {event.hold}") if event.hold else ("pass", None)\n')
        self.rule_set("b-holder", 'def prepare(event):\n    event.hold = {"until": 1}\n\ndef handle(event):\n    return "pass", None\n')
        self.assertEqual(self.hook()["permissionDecisionReason"], "held: {'until': 1}")

    def test_disable_turns_every_rule_set_off(self):
        self.rule_set("alpha", 'def handle(event):\n    return "deny", "no"\n')
        self.env["HOOK_RUNTIME_DISABLE"] = "1"
        self.assertIsNone(self.hook())

    def test_trace_records_which_rule_sets_acted(self):
        self.rule_set("alpha", 'def handle(event):\n    return "deny", "no"\n')
        self.rule_set("beta", 'def handle(event):\n    return "pass", None\n')
        self.env["HOOK_RUNTIME_TRACE"] = "1"
        self.hook()
        line = json.loads((self.state / "trace.jsonl").read_text())
        self.assertEqual((line["action"], line["by"]), ("deny", ["alpha"]))


class LegacyAutorunHook(Harness):
    def test_autorun_s_old_entry_point_runs_the_runtime_beside_it(self):
        payload = {**PRE_TOOL, "tool_input": {"command": "pgrep -f pgrep"}}
        r = self.run_py(AUTORUN_SKILL / "scripts" / "autorun.py", "hook", "claude", "PreToolUse", stdin=json.dumps(payload))
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(json.loads(r.stdout)["hookSpecificOutput"]["permissionDecision"], "deny")

    def test_without_the_runtime_the_old_entry_point_passes(self):
        lone = self.base / "skills" / "autorun"
        shutil.copytree(AUTORUN_SKILL, lone, ignore=shutil.ignore_patterns("__pycache__"))
        r = self.run_py(lone / "scripts" / "autorun.py", "hook", "claude", "PreToolUse", stdin=json.dumps(PRE_TOOL))
        self.assertEqual((r.returncode, r.stdout, r.stderr), (0, "", ""))


if __name__ == "__main__":
    unittest.main()
