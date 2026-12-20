import datetime
import json
import pathlib
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
TIMELINE = ROOT / "skills" / "skill-master" / "reflect" / "scripts" / "timeline.py"
START = datetime.datetime(2026, 12, 1, 9, 0, tzinfo=datetime.timezone.utc)


class Session:
    """A Claude Code transcript written row by row, each row at the given minute and second since the start."""

    def __init__(self, folder):
        self.path = pathlib.Path(folder) / "s-1.jsonl"
        self.rows, self.n = [], 0

    def at(self, minute, second=0):
        return (START + datetime.timedelta(minutes=minute, seconds=second)).isoformat()

    def user(self, minute, content):
        self.rows.append({"type": "user", "timestamp": self.at(minute), "message": {"role": "user", "content": content}})

    def turn(self, minute, *calls, text=None, output=100, context=1000, second=0):
        self.n += 1
        content = ([{"type": "text", "text": text}] if text else []) + [
            {"type": "tool_use", "id": f"t{self.n}-{i}", "name": name, "input": given} for i, (name, given) in enumerate(calls)]
        self.rows.append({"type": "assistant", "timestamp": self.at(minute, second), "message": {
            "id": f"m{self.n}", "role": "assistant", "content": content,
            "usage": {"input_tokens": context, "output_tokens": output}}})
        return [f"t{self.n}-{i}" for i in range(len(calls))]

    def results(self, minute, ids, text="ok", error=False, second=0):
        self.rows.append({"type": "user", "timestamp": self.at(minute, second), "message": {"role": "user", "content": [
            {"type": "tool_result", "tool_use_id": i, "content": text, "is_error": error} for i in ids]}})

    def write(self):
        self.path.write_text("".join(json.dumps(r) + "\n" for r in self.rows))
        return self.path


class Timeline(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        s = Session(self.tmp.name)
        s.user(0, "Ship the export feature")
        s.results(0, s.turn(0, ("Read", {"file_path": "/x/.claude/skills/feature/SKILL.md"})), "# Feature")
        s.results(1, s.turn(1, ("Bash", {"command": "python3 guard.py todo show 1"})), "Item 1 (from feature):\nSettle what proves it.")
        for minute in range(2, 7):
            s.results(minute, s.turn(minute, ("Bash", {"command": f"gh pr view {minute}"})), f"pr {minute}")
        s.results(13, s.turn(7, ("Bash", {"command": "npm test"})), "tests ok")
        s.results(13, s.turn(13, ("Bash", {"command": "curl -f localhost"})), "refused", error=True, second=5)
        s.results(13, s.turn(13, ("Bash", {"command": "curl -f localhost"}), second=10), "refused", error=True, second=15)
        s.results(14, s.turn(14, ("Bash", {"command": "cat big.log"})), "x" * 25000)
        s.user(15, "<command-message>reply</command-message>\n<command-name>/reply</command-name>\n<command-args>now</command-args>")
        s.turn(15, text="Replying.")
        for minute in range(16, 19):
            s.user(minute, "<task-notification>\n<task-id>b1</task-id>\n</task-notification>")
            s.turn(minute, text="Still waiting.")
        s.turn(43, text="Done waiting.")
        self.session = s.write()
        agents = self.session.parent / "s-1" / "subagents"
        agents.mkdir(parents=True)
        (agents / "agent-a1.jsonl").write_text(json.dumps({"type": "assistant", "timestamp": s.at(3), "message": {
            "id": "sub", "content": [], "usage": {"output_tokens": 4000}}}) + "\n" + json.dumps(
            {"type": "assistant", "timestamp": s.at(5), "message": {"id": "sub2", "content": [], "usage": {"output_tokens": 1000}}}) + "\n")
        (agents / "agent-a1.meta.json").write_text(json.dumps({"description": "Review the export diff"}))

    def timeline(self, *args):
        r = subprocess.run([sys.executable, str(TIMELINE), str(self.session), *args], capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr)
        return r.stdout

    def test_a_linked_skill_finds_the_installed_telemetry_script(self):
        root = pathlib.Path(self.tmp.name)
        source = root / "source" / "reflect"
        shutil.copytree(TIMELINE.parent, source / "scripts", ignore=shutil.ignore_patterns("__pycache__"))
        installed = root / "manual"
        installed.mkdir()
        (installed / "reflect").symlink_to(source, target_is_directory=True)
        (installed / "telemetry").symlink_to(ROOT / "skills" / "shared" / "telemetry", target_is_directory=True)
        script = installed / "reflect" / "scripts" / "timeline.py"
        result = subprocess.run([sys.executable, str(script), str(self.session)], capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, self.timeline())

    def test_it_cuts_the_session_at_prompts_skills_and_steps_and_flags_what_wasted_time(self):
        self.timeline("--json", str(pathlib.Path(self.tmp.name) / "t.json"))
        found = json.loads((pathlib.Path(self.tmp.name) / "t.json").read_text())
        self.assertEqual([s["label"] for s in found], ["prompt: Ship the export feature", "step: Settle what proves it.", "/reply"])
        first, step, reply = found
        self.assertEqual(first["skills"], ["feature"])
        self.assertEqual(step["subagents"], [{"description": "Review the export diff", "wall_min": 2.0, "output_k": 5.0}])
        self.assertIn("slow Bash 6.0m: {\"command\": \"npm test\"}", step["flags"])
        self.assertFalse([f for f in step["flags"] if f.startswith("idle")], "a call still running is a wait, not idle time")
        self.assertIn("5 turns in a row of gh pr view", step["flags"])
        self.assertIn("2 tool errors", step["flags"])
        self.assertIn("big result 25k chars from Bash: {\"command\": \"cat big.log\"}", step["flags"])
        self.assertIn("3 of 5 turns answered background notifications", reply["flags"])
        self.assertTrue(any(f.startswith("idle 25m") for f in reply["flags"]), reply["flags"])

    def test_the_table_puts_flagged_stretches_first_and_an_excerpt_reads_one_stretch(self):
        table = self.timeline()
        self.assertIn("3 stretches over 43 minutes", table)
        lines = [line for line in table.splitlines() if line[:3].strip().isdigit()]
        self.assertTrue(lines[0].lstrip().startswith("3 "), table)
        excerpt = self.timeline("--excerpt", "2", "--chars", "400")
        self.assertIn("call Bash: {\"command\": \"python3 guard.py todo show 1\"}", self.timeline("--excerpt", "1"))
        self.assertIn("call Bash: {\"command\": \"gh pr view 2\"}", excerpt)
        self.assertIn("clipped at 400 chars", excerpt)


class Copies(unittest.TestCase):
    def test_reflect_finds_repeats_with_the_same_chains_py_as_eval_skill(self):
        copy = TIMELINE.parent / "chains.py"
        original = ROOT / "skills" / "skill-master" / "eval-skill" / "scripts" / "chains.py"
        self.assertEqual(copy.read_text(), original.read_text(), "copy eval-skill's chains.py into reflect/scripts unchanged")


if __name__ == "__main__":
    unittest.main()
