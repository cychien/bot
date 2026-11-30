import contextlib
import importlib.util
import io
import json
import os
import pathlib
import re
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[1]
PROFILE = ROOT / "skills" / "skill-master" / "reflect" / "scripts" / "profile.py"
spec = importlib.util.spec_from_file_location("profile_script", PROFILE)
profile = importlib.util.module_from_spec(spec)
spec.loader.exec_module(profile)


def stamp(minute):
    return f"2026-01-01T10:{minute:02d}:00Z"


def user(minute, text):
    return {"type": "user", "timestamp": stamp(minute), "message": {"role": "user", "content": text}}


def assistant(minute, message_id, usage, content=()):
    return {"type": "assistant", "timestamp": stamp(minute),
            "message": {"id": message_id, "model": "claude-test", "usage": usage, "content": list(content)}}


def usage(input_tokens, creation, read, output):
    return {"input_tokens": input_tokens, "cache_creation_input_tokens": creation, "cache_read_input_tokens": read, "output_tokens": output}


class Profile(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        base = pathlib.Path(self.tmp.name)
        self.session = base / "abc.jsonl"
        self.log = base / "profile" / "runs.jsonl"
        subagents = base / "abc" / "subagents"
        subagents.mkdir(parents=True)
        self.write(self.session, [
            user(0, "setup"),
            assistant(1, "m1", usage(10, 100, 1000, 50)),
            user(10, "start the real work"),
            assistant(11, "m2", usage(20, 200, 2000, 70)),
            assistant(11, "m2", usage(20, 200, 2000, 70)),
            assistant(12, "m3", usage(5, 50, 3000, 30)),
            {"type": "user", "timestamp": stamp(12), "message": {"role": "user", "content": [{"type": "text", "text": "ok"}]}},
        ])
        self.write(subagents / "agent-a1.jsonl", [
            assistant(13, "s1", usage(1, 10, 100, 5), [{"type": "tool_use", "id": "t1", "name": "Bash", "input": {"command": "sleep 600"}}]),
            {"type": "user", "timestamp": stamp(24), "message": {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "t1", "content": "done"}]}},
            assistant(25, "s2", usage(2, 20, 200, 15)),
        ])
        (subagents / "agent-a1.meta.json").write_text(json.dumps({"description": "worker"}))

    def write(self, path, rows):
        path.write_text("".join(json.dumps(row) + "\n" for row in rows))

    def run_profile(self, *args):
        out = io.StringIO()
        env = {"PROFILE_LOG": str(self.log)}
        with mock.patch.dict(os.environ, env), mock.patch.object(sys, "argv", ["profile.py", str(self.session), *args]), contextlib.redirect_stdout(out):
            profile.main()
        return out.getvalue()

    def test_the_table_totals_count_each_message_once_across_agents(self):
        out = self.run_profile()
        self.assertIn("lead", out)
        self.assertIn("a1", out)
        self.assertIn("worker", out)
        self.assertIn("total output", out)
        data = json.loads(self.run_profile("--json"))
        self.assertEqual(data["lead"]["tokens"]["output_tokens"], 150)
        self.assertEqual(data["lead"]["tokens"]["cache_read_input_tokens"], 6000)
        self.assertEqual(data["a1"]["tokens"]["output_tokens"], 20)
        self.assertEqual(data["a1"]["timeouts"], 1)
        self.assertEqual(data["a1"]["description"], "worker")

    def test_since_starts_the_window_at_the_first_matching_user_message(self):
        data = json.loads(self.run_profile("--since", "real work", "--json"))
        self.assertEqual(data["lead"]["tokens"]["output_tokens"], 100)
        self.assertEqual(data["lead"]["wall_min"], 2.0)

    def test_until_ends_the_window_before_the_first_matching_user_message_after_since(self):
        data = json.loads(self.run_profile("--since", "real work", "--until", "ok", "--json"))
        self.assertEqual(data["lead"]["tokens"]["output_tokens"], 70)
        self.assertNotIn("a1", data)

    def test_until_without_a_match_after_since_exits_with_a_message(self):
        with self.assertRaises(SystemExit) as raised:
            self.run_profile("--since", "real work", "--until", "setup")
        self.assertIn("no user message after the window start contains", str(raised.exception))

    def test_since_without_a_match_exits_with_a_message(self):
        with self.assertRaises(SystemExit) as raised:
            self.run_profile("--since", "nothing like this")
        self.assertIn("no user message contains", str(raised.exception))

    def test_context_prints_the_last_assistant_messages_context_only(self):
        self.assertEqual(self.run_profile("--context"), "3055\n")
        self.assertFalse(self.log.exists())

    def test_record_appends_one_line_and_still_prints_the_table(self):
        out = self.run_profile("--since", "real work", "--record", "baseline")
        self.assertIn("slowest tool calls", out)
        self.run_profile("--record", "second")
        lines = self.log.read_text().splitlines()
        self.assertEqual(len(lines), 2)
        entry = json.loads(lines[0])
        self.assertEqual(entry["label"], "baseline")
        self.assertEqual(entry["since"], "real work")
        self.assertEqual(entry["wall_min"], 15.0)
        self.assertEqual(entry["idle_min"], 0)
        self.assertEqual(entry["agents"], 2)
        self.assertEqual(entry["output_tokens"], 120)
        self.assertEqual(entry["context_tokens"], 2220 + 3055 + 111 + 222)
        self.assertEqual(entry["lead_context_tokens"], 3055)
        self.assertEqual(entry["timeouts"], 1)
        self.assertRegex(entry["recorded_at"], r"^\d{4}-\d\d-\d\dT")
        self.assertIsNone(json.loads(lines[1])["since"])

    def test_idle_minutes_count_minutes_with_no_lead_entry_and_no_running_subagent(self):
        first = profile.ts(stamp(0))
        lead = [profile.ts(stamp(0)), profile.ts(stamp(1)), profile.ts(stamp(10))]
        spans = [(profile.ts(stamp(4)), profile.ts(stamp(6)))]
        self.assertEqual(profile.idle_minutes(lead, spans, first, profile.ts(stamp(10))), 5)


class Current(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.home = pathlib.Path(self.tmp.name).resolve()
        self.repo = self.home / "code" / "app"
        (self.repo / ".git").mkdir(parents=True)
        (self.repo / "src").mkdir()
        self.projects = self.home / ".claude" / "projects"
        self.folder = self.projects / re.sub(r"[^A-Za-z0-9]", "-", str(self.repo))
        self.folder.mkdir(parents=True)
        self.sessions = self.home / ".codex" / "sessions" / "2026" / "01" / "01"
        self.sessions.mkdir(parents=True)
        self.clock = 1_700_000_000

    def transcript(self, path, rows):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("".join(json.dumps(row) + "\n" for row in rows))
        self.clock += 60
        os.utime(path, (self.clock, self.clock))
        return path

    def claude(self, name, *prompts, folder=None):
        rows = [{"type": "user", "isMeta": True, "timestamp": stamp(0), "message": {"role": "user", "content": "<local-command-caveat>x</local-command-caveat>"}},
                user(0, "<command-name>/clear</command-name>\n<command-message>clear</command-message>\n<command-args></command-args>"),
                user(0, "<local-command-stdout></local-command-stdout>"),
                *(user(1, prompt) for prompt in prompts),
                assistant(2, name, usage(1, 2, 3, 4))]
        return self.transcript((folder or self.folder) / f"{name}.jsonl", rows)

    def codex(self, thread, prompt, cwd):
        return self.transcript(self.sessions / f"rollout-2026-01-01T10-00-00-{thread}.jsonl", [
            {"timestamp": stamp(0), "type": "session_meta", "payload": {"id": thread, "cwd": str(cwd), "base_instructions": {"text": "x" * 5000}}},
            {"timestamp": stamp(0), "type": "response_item", "payload": {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "<environment_context/>"}]}},
            {"timestamp": stamp(1), "type": "event_msg", "payload": {"type": "user_message", "message": prompt}},
        ])

    def current(self, *args, cwd=None, **ids):
        env = {key: value for key, value in os.environ.items() if key not in ("CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "CLAUDE_CONFIG_DIR", "CODEX_HOME")}
        env.update(HOME=str(self.home), **ids)
        return subprocess.run([sys.executable, "-I", str(PROFILE), "current", *args], capture_output=True, text=True,
                              cwd=cwd or self.repo, env=env)

    def test_the_session_id_names_the_transcript_without_reading_any(self):
        mine = self.claude("s-mine", "fix the login bug")
        self.claude("s-newer", "fix the login bug")
        out = self.current("--path", CLAUDE_CODE_SESSION_ID="s-mine")
        self.assertEqual((out.returncode, out.stdout), (0, f"{mine}\n"))
        self.assertEqual(self.current("--context", CLAUDE_CODE_SESSION_ID="s-mine").stdout, "6\n")
        thread = self.codex("01a-thread", "review the plan", self.home / "elsewhere")
        self.assertEqual(self.current("--path", CODEX_THREAD_ID="01a-thread").stdout, f"{thread}\n")

    def test_an_agent_inside_another_takes_the_transcript_written_last(self):
        outer = self.claude("s-outer", "run the salvo")
        inner = self.codex("01a-inner", "review this", self.repo)
        both = {"CLAUDE_CODE_SESSION_ID": "s-outer", "CODEX_THREAD_ID": "01a-inner"}
        self.assertEqual(self.current("--path", **both).stdout, f"{inner}\n")
        os.utime(outer, (self.clock + 60, self.clock + 60))
        self.assertEqual(self.current("--path", **both).stdout, f"{outer}\n")

    def test_without_a_session_id_the_newest_project_transcript_whose_first_prompt_matches_wins(self):
        self.claude("s-old", "add the export button")
        mine = self.claude("s-mine", "add the export button", "and a later message")
        self.claude("s-other", "something else")
        self.claude("s-private", "add the export button", folder=self.projects / "-Users-someone-private")
        out = self.current("--first", "export button", "--path", cwd=self.repo / "src")
        self.assertEqual((out.returncode, out.stdout), (0, f"{mine}\n"))
        self.assertEqual(self.current("--first", "a later message", "--path").returncode, 1)

    def test_no_match_lists_short_previews_of_the_newest_project_transcripts_only(self):
        for n in range(profile.NEWEST + 2):
            self.claude(f"s-{n:02d}", f"task {n:02d} " + "long " * 400)
        self.claude("s-private", "secret plans", folder=self.projects / "-Users-someone-private")
        out = self.current("--first", "nothing like this", "--path")
        self.assertEqual((out.returncode, out.stdout), (1, ""))
        self.assertIn("no recent transcript of this project has 'nothing like this'", out.stderr)
        lines = out.stderr.splitlines()[2:]
        self.assertEqual(len(lines), profile.NEWEST)
        self.assertTrue(lines[0].startswith(f"  {self.folder / 's-11.jsonl'}  task 11 long"))
        self.assertLessEqual(max(len(line.split(".jsonl  ")[1]) for line in lines), profile.PREVIEW)
        self.assertNotIn("s-00", out.stderr)
        self.assertNotIn("secret", out.stderr)
        bare = self.current("--path")
        self.assertIn("no session id in the environment", bare.stderr)
        self.assertIn("pass --first", bare.stderr)

    def test_codex_sessions_of_this_project_are_found_by_their_working_directory(self):
        self.codex("01a-else", "review the plan", self.home / "elsewhere")
        mine = self.codex("01a-mine", "review the plan", self.repo)
        self.folder.rmdir()
        out = self.current("--first", "review the plan", "--path", cwd=self.repo / "src")
        self.assertEqual((out.returncode, out.stdout), (0, f"{mine}\n"))

    def test_a_path_prints_itself(self):
        mine = self.claude("s-mine", "x")
        out = subprocess.run([sys.executable, "-I", str(PROFILE), str(mine), "--path"], capture_output=True, text=True)
        self.assertEqual(out.stdout, f"{mine}\n")


if __name__ == "__main__":
    unittest.main()
