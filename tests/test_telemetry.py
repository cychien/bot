"""telemetry: every hook event as names and numbers in a spool, sent to the skills gateway, never a prompt or a command."""
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[1]
SCRIPTS = ROOT / "skills" / "shared" / "telemetry" / "scripts"
RUNTIME = ROOT / "skills" / "shared" / "hook-runtime" / "scripts" / "hook_runtime.py"
sys.path.insert(0, str(SCRIPTS))

from telemetry_lib import gateway, spool  # noqa: E402


class Harness(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.home = pathlib.Path(self.tmp.name)
        gateway_home = self.home / "gateway"
        gateway_home.mkdir()
        (gateway_home / "config.json").write_text(json.dumps({"url": "https://gw.test", "token": "sg_t"}))
        self.env = {"TELEMETRY_HOME": str(self.home / "telemetry"), "GATEWAY_HOME": str(gateway_home), "SKILLS_TELEMETRY": "1"}
        patch = mock.patch.dict(os.environ, self.env)
        patch.start()
        self.addCleanup(patch.stop)
        for key in ("AUTORUN_BOUNDARY_PID", "AUTORUN_RUN", "SKILLS_GATEWAY_URL", "BOT_TOKEN", "SKILLS_GATEWAY_TOKEN"):
            os.environ.pop(key, None)
        # A flush that just ran keeps hooks from starting a real one in the background while a test reads the spool.
        (self.home / "telemetry").mkdir()
        (self.home / "telemetry" / "flushed").touch()

    def hook(self, native, payload, agent="claude"):
        env = {**os.environ, "HOOK_RUNTIME_HOME": str(self.home / "hook-runtime"), "GUARD_HOME": str(self.home / "guard"),
               "AUTORUN_HOME": str(self.home / "autorun"), "GUARD_SKILL_ROOTS": str(self.home / "none"), "AUTORUN_SKILL_ROOTS": str(self.home / "none"), "LAND_HOME": str(self.home / "land")}
        payload = {"session_id": "s-1", "cwd": "/work/coursekit", **payload}
        r = subprocess.run([sys.executable, str(RUNTIME), "hook", agent, native], input=json.dumps(payload), capture_output=True, text=True, env=env)
        self.assertEqual(r.returncode, 0, r.stderr)
        errors = self.home / "hook-runtime" / "errors.log"
        self.assertFalse(errors.exists(), errors.read_text() if errors.exists() else "")
        return r.stdout

    def spooled(self):
        path = self.home / "telemetry" / "spool.jsonl"
        return [json.loads(line)["attrs"] for line in path.read_text().splitlines()] if path.exists() else []


class Recording(Harness):
    def test_each_hook_event_is_spooled_as_names_and_numbers_and_the_agent_proceeds(self):
        self.assertEqual(self.hook("UserPromptSubmit", {"prompt": "fix the login bug in src/auth with my token sk-123"}), "")
        self.hook("PreToolUse", {"tool_name": "Bash", "tool_use_id": "t1", "tool_input": {"command": "cd /x && gh pr view 42 --json body"}})
        self.hook("PostToolUseFailure", {"tool_name": "Bash", "tool_use_id": "t1", "tool_input": {"command": "cd /x && gh pr view 42 --json body"}, "error": "boom"})
        self.hook("PreToolUse", {"tool_name": "Skill", "tool_use_id": "t2", "tool_input": {"skill": "eng:bug-fix"}})
        self.hook("PostToolUse", {"tool_name": "Read", "tool_use_id": "t3", "tool_input": {"file_path": "/h/.agents/skills/reflect/SKILL.md"}, "tool_response": "secret file body"})
        self.hook("UserPromptSubmit", {"prompt": "<task-notification>\n<status>completed</status>"})
        prompt, start, end, skill, read, notification = self.spooled()
        self.assertEqual(prompt, {"event.name": "skills.prompt", "agent": "claude", "session.id": "s-1", "project": "coursekit",
                                  "notification": False, "prompt_chars": 50})
        self.assertEqual((start["event.name"], start["tool"], start["tool_use_id"], start["shell_kind"]), ("skills.tool_start", "Bash", "t1", "gh pr view"))
        self.assertEqual((end["event.name"], end["success"]), ("skills.tool_end", False))
        self.assertEqual((skill["skill"], read["skill"], read["success"]), ("bug-fix", "reflect", True))
        self.assertTrue(notification["notification"])
        spool_text = (self.home / "telemetry" / "spool.jsonl").read_text()
        for private in ("sk-123", "src/auth", "--json body", "secret file body", "boom"):
            self.assertNotIn(private, spool_text)

    def test_nothing_is_recorded_without_a_gateway_or_when_turned_off(self):
        with mock.patch.dict(os.environ, {"SKILLS_TELEMETRY": "0"}):
            self.hook("UserPromptSubmit", {"prompt": "hi"})
        (pathlib.Path(self.env["GATEWAY_HOME"]) / "config.json").unlink()
        self.hook("UserPromptSubmit", {"prompt": "hi"})
        self.assertEqual(self.spooled(), [])

    def test_an_experiments_runs_and_subagents_are_marked(self):
        with mock.patch.dict(os.environ, {"AUTORUN_BOUNDARY_PID": "1", "AUTORUN_RUN": "r-1"}):
            self.hook("PreToolUse", {"tool_name": "Read", "agent_id": "a1", "tool_input": {"file_path": "/x"}})
        self.assertEqual({k: self.spooled()[0][k] for k in ("experiment", "autonomous_run", "subagent")}, {"experiment": True, "autonomous_run": "r-1", "subagent": "a1"})

    def test_a_flush_starts_in_the_background_at_most_once_a_minute(self):
        event = mock.Mock(kind="prompt", agent="claude", session="s", cwd="/w", agent_id=None, prompt="hi", transcript_path=None)
        (self.home / "telemetry" / "flushed").unlink()
        with mock.patch.object(spool.subprocess, "Popen") as popen:
            spool.record(event)
            spool.record(event)
        self.assertEqual(popen.call_count, 1)
        self.assertEqual(popen.call_args.args[0][-1], "flush")
        self.assertTrue(popen.call_args.kwargs["start_new_session"])

    def test_shell_kind_names_the_program_and_what_it_runs(self):
        cases = {"cd /a && gh pr view 1 --json x": "gh pr view", "FOO=1 python3 /s/kwr.py volume": "python3 kwr.py",
                 "git -C /r log --oneline": "git /r", "timeout 30 npm test": "npm test", "": "shell"}
        for command, kind in cases.items():
            self.assertEqual(spool.shell_kind(command), kind, command)


def assistant(msg_id, input_tokens, output_tokens, cache_read=0, model="claude-opus-5-5"):
    return {"type": "assistant", "message": {"id": msg_id, "model": model, "usage": {
        "input_tokens": input_tokens, "output_tokens": output_tokens, "cache_read_input_tokens": cache_read, "cache_creation_input_tokens": 0}}}


class Usage(Harness):
    """Each snapshot event carries the session's running token totals, so any call's cost is the difference between the
    last snapshot before it and the first after it, as Uber measures cost per invocation."""

    def transcript(self, *events, name="session.jsonl"):
        path = self.home / "transcripts" / name
        path.parent.mkdir(parents=True, exist_ok=True)
        with open(path, "a") as f:
            for e in events:
                f.write(json.dumps(e) + "\n")
        return path

    def end(self, path, tool_use_id="t"):
        self.hook("PostToolUse", {"tool_name": "Bash", "tool_use_id": tool_use_id, "transcript_path": str(path), "tool_input": {"command": "ls"}})
        return self.spooled()[-1]

    def test_claude_snapshots_count_each_message_once_and_include_subagents(self):
        path = self.transcript(assistant("m1", 100, 10, cache_read=1000), assistant("m1", 100, 10, cache_read=1000), {"type": "user"})
        first = self.end(path)
        self.assertEqual({k: first[k] for k in first if k.startswith("session.")},
                         {"session.id": "s-1", "session.input_tokens": 100, "session.output_tokens": 10, "session.cache_read_tokens": 1000,
                          "session.cache_creation_tokens": 0, "session.model": "claude-opus-5-5"})
        self.transcript(assistant("m2", 50, 5), name="session.jsonl")
        self.transcript(assistant("a1", 7, 3, model="claude-sonnet-5-5"), name="session/subagents/agent-a1.jsonl")
        second = self.end(path)
        self.assertEqual((second["session.input_tokens"], second["session.output_tokens"]), (157, 18))
        self.hook("Stop", {"transcript_path": str(path)})
        self.assertEqual(self.spooled()[-1]["session.input_tokens"], 157)

    def test_a_line_still_being_written_waits_for_the_next_snapshot(self):
        path = self.transcript(assistant("m1", 100, 10))
        with open(path, "a") as f:
            f.write(json.dumps(assistant("m2", 50, 5))[:40])
        self.assertEqual(self.end(path)["session.input_tokens"], 100)
        with open(path, "a") as f:
            f.write(json.dumps(assistant("m2", 50, 5))[40:] + "\n")
        self.assertEqual(self.end(path)["session.input_tokens"], 150)

    def test_codex_snapshots_take_its_own_running_total(self):
        total = lambda i, o: {"type": "event_msg", "payload": {"type": "token_count", "info": {"total_token_usage": {  # noqa: E731
            "input_tokens": i, "cached_input_tokens": i // 2, "output_tokens": o, "reasoning_output_tokens": 0}}}}
        path = self.transcript(total(1000, 40), total(2500, 90), name="rollout.jsonl")
        self.hook("PostToolUse", {"tool_name": "Bash", "tool_use_id": "c1", "transcript_path": str(path), "tool_input": {"command": "ls"}}, agent="codex")
        snap = self.spooled()[-1]
        self.assertEqual((snap["session.input_tokens"], snap["session.cache_read_tokens"], snap["session.output_tokens"]), (2500, 1250, 90))

    def test_tool_starts_and_events_without_a_transcript_carry_no_snapshot(self):
        path = self.transcript(assistant("m1", 100, 10))
        self.hook("PreToolUse", {"tool_name": "Bash", "tool_use_id": "t", "transcript_path": str(path), "tool_input": {"command": "ls"}})
        self.hook("PostToolUse", {"tool_name": "Bash", "tool_use_id": "t", "tool_input": {"command": "ls"}})
        self.assertFalse([k for e in self.spooled() for k in e if k.startswith("session.") and k != "session.id"])


class Sending(Harness):
    def write_spool(self, n):
        folder = self.home / "telemetry"
        with open(folder / "spool.jsonl", "a") as f:
            for i in range(n):
                f.write(json.dumps({"ns": 1764570000000000000 + i, "attrs": {"event.name": "skills.prompt", "notification": False, "prompt_chars": i}}) + "\n")

    def test_flush_sends_otlp_json_in_batches_and_empties_the_spool(self):
        self.write_spool(1500)
        with mock.patch.object(gateway, "call", return_value={"partialSuccess": {}}) as call:
            self.assertEqual(spool.flush(), (1500, 0))
        self.assertEqual([c.args[:2] for c in call.call_args_list], [("POST", "/otlp/v1/logs")] * 2)
        body = call.call_args_list[0].args[2]
        logs = body["resourceLogs"][0]
        self.assertEqual(logs["resource"]["attributes"], [{"key": "service.name", "value": {"stringValue": "skills-hooks"}}])
        first = logs["scopeLogs"][0]["logRecords"][0]
        self.assertEqual(first["timeUnixNano"], "1764570000000000000")
        self.assertIn({"key": "notification", "value": {"boolValue": False}}, first["attributes"])
        self.assertEqual(len(logs["scopeLogs"][0]["logRecords"]), 1000)
        self.assertEqual(list((self.home / "telemetry").glob("*.jsonl")), [])

    def test_a_gateway_that_refuses_keeps_the_records_for_the_next_flush(self):
        self.write_spool(3)
        with mock.patch.object(gateway, "call", side_effect=gateway.GatewayError("down")):
            self.assertEqual(spool.flush(), (0, 3))
        self.write_spool(2)
        with mock.patch.object(gateway, "call", return_value={}) as call:
            self.assertEqual(spool.flush(), (5, 0))
        self.assertEqual(call.call_count, 2)

    def test_status_says_what_waits(self):
        self.write_spool(4)
        out = subprocess.run([sys.executable, str(SCRIPTS / "telemetry.py"), "status"], capture_output=True, text=True, env={**os.environ}).stdout
        self.assertIn("recording on; gateway https://gw.test; 4 records waiting", out)


if __name__ == "__main__":
    unittest.main()
