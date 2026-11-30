import json
import os
import pathlib
import subprocess
import sys
import tempfile
import unittest

SCRIPT = pathlib.Path(__file__).resolve().parents[1] / "skills/skill-master/eval-skill/scripts/blind.py"
SESSION = {"session_id": "s-1", "parent_tool_use_id": None}


def claude_transcript(*calls):
    events = [{"type": "system", "subtype": "init", "session_id": "s-1", "model": "claude-x", "tools": ["Bash", "Read", "Skill"]}]
    for n, (tool, args, result, is_error) in enumerate(calls):
        if tool == "base directory":
            events.append({"type": "user", "message": {"role": "user", "content": [
                {"type": "text", "text": f"Base directory for this skill: {args}\n\n# Notes"}]}, "isSynthetic": True, **SESSION})
            continue
        events.append({"type": "assistant", "message": {"id": f"msg_{n}", "type": "message", "role": "assistant", "model": "claude-x",
                                                        "content": [{"type": "tool_use", "id": f"toolu_{n}", "name": tool, "input": args}]}, **SESSION})
        events.append({"type": "user", "message": {"role": "user", "content": [{"tool_use_id": f"toolu_{n}", "type": "tool_result",
                                                                                "content": result, "is_error": is_error}]}, **SESSION})
    events.append({"type": "result", "subtype": "success", "is_error": False, "result": "Done.", **SESSION})
    return events


def codex_transcript(*commands):
    events = [{"type": "thread.started", "thread_id": "t-1"}, {"type": "turn.started"}]
    for n, (command, code) in enumerate(commands):
        events.append({"type": "item.completed", "item": {"id": f"item_{n}", "type": "command_execution", "command": f"/bin/zsh -lc \"{command}\"",
                                                          "aggregated_output": "", "exit_code": code, "status": "completed" if code == 0 else "failed"}})
    events.append({"type": "item.completed", "item": {"id": "item_9", "type": "agent_message", "text": "Done."}})
    events.append({"type": "turn.completed", "usage": {}})
    return events


class Blind(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = pathlib.Path(os.path.realpath(self.tmp.name))
        self.home = self.root / "home"
        user_copy = self.home / ".agents" / "skills" / "notes"
        user_copy.mkdir(parents=True)
        (user_copy / "SKILL.md").write_text("---\nname: notes\n---\n")
        self.exp = self.root / "eval-notes"
        self.env = {**os.environ, "HOME": str(self.home), "CODEX_HOME": str(self.home / ".codex")}
        self.run_dirs = {}

    def tearDown(self):
        self.tmp.cleanup()

    def arm(self, arm, runs, shadow=True):
        out = self.exp / f"{arm}-runs"
        manifest = {"status": "done", "source": str(self.exp / arm / "shop"), "repo": None, "base_tree": None,
                    "shadow_root": str(self.root / f"shadow-{arm}") if shadow else None,
                    "shadow_home": str(self.root / f"shadow-{arm}" / "home") if shadow else None, "clean_room": True, "runs": []}
        for n, (key, spec, events, ok) in enumerate(runs, 1):
            agent, model = spec.split(":")
            label = f"{n}-{model}"
            run_dir = out / label
            run_dir.mkdir(parents=True)
            workspace = self.root / f"ws-{key}"
            run = {"spec": spec, "agent": agent, "model": model, "effort": None, "label": label, "dir": str(run_dir),
                   "workspace_root": str(workspace), "work": str(workspace / "shop"), "checkout": str(workspace / "shop"),
                   "transcript": str(run_dir / "transcript.jsonl"), "result": str(run_dir / "result.md"), "ok": ok}
            if not ok:
                run["error"] = "exit code 1"
            (run_dir / "transcript.jsonl").write_text("".join(json.dumps(e) + "\n" for e in events(workspace / "shop")))
            (run_dir / "result.md").write_text("Done.\n")
            manifest["runs"].append(run)
            self.run_dirs[key] = str(run_dir)
        (out / "salvo.json").write_text(json.dumps(manifest))
        return f"{arm}={out}"

    def blind(self, *args):
        return subprocess.run([sys.executable, str(SCRIPT), *args], env=self.env, capture_output=True, text=True)

    def build(self):
        variant = self.arm("variant", [
            ("skill-tool", "claude:opus-x", lambda ws: claude_transcript(
                ("Skill", {"skill": "notes"}, "Launching skill: notes", False),
                ("base directory", f"{ws}/.claude/skills/notes", None, False),
                ("Read", {"file_path": f"{ws}/.agents/skills/notes/references/style.md"}, "style", False),
                ("Read", {"file_path": f"{ws}/.agents/skills/notes/references/gone.md"}, "File does not exist.", True)), True),
            ("never", "claude:sonnet-x", lambda ws: claude_transcript(("Read", {"file_path": f"{ws}/app.py"}, "print()", False), *[
                ("Bash", {"command": f"cd {ws} && gh pr view {n} --json title"}, "{}", False) for n in range(1, 5)]), True),
            ("codex", "codex:gpt-x", lambda ws: codex_transcript(
                (f"cat {self.home}/.agents/skills/notes/SKILL.md.bak", 1),
                ("sed -n '1,200p' .agents/skills/notes/SKILL.md", 0),
                ("cat ~/.agents/skills/notes/references/extra.md", 0)), True),
            ("no-base", "claude:haiku-x", lambda ws: claude_transcript(("Skill", {"skill": "notes"}, "Launching skill: notes", False)), True),
        ])
        baseline = self.arm("baseline", [
            ("peek", "claude:opus-x", lambda ws: claude_transcript(
                ("Bash", {"command": f"cat {self.exp}/variant/shop/.agents/skills/notes/SKILL.md"}, "---", False)), True),
            ("failed", "claude:sonnet-x", lambda ws: claude_transcript(), False),
        ], shadow=False)
        proc = self.blind("pack", "--packet", str(self.exp / "packet"), "--key", str(self.exp / "key.json"), "--skill", "notes", variant, baseline)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        key = json.loads((self.exp / "key.json").read_text())
        labels = {next(k for k, d in self.run_dirs.items() if d == entry["run_dir"]): letter for letter, entry in key["labels"].items()}
        return key, labels

    def test_the_key_records_each_runs_skill_reads_by_copy_and_the_packet_does_not(self):
        key, labels = self.build()
        notes = {name: key["labels"][letter]["skills"]["notes"] for name, letter in labels.items()}
        self.assertEqual(notes["skill-tool"]["loaded"], True)
        self.assertEqual([(r["via"], r["copy"], r["file"]) for r in notes["skill-tool"]["reads"]],
                         [("skill", "own", "SKILL.md"), ("read", "own", "references/style.md")])
        self.assertTrue(notes["skill-tool"]["reads"][0]["path"].endswith("/ws-skill-tool/shop/.claude/skills/notes/SKILL.md"))
        self.assertEqual(notes["never"], {"loaded": False, "reads": []})
        self.assertEqual([(r["copy"], r["file"]) for r in notes["codex"]["reads"]],
                         [("own", "SKILL.md"), ("user level", "references/extra.md")])
        self.assertEqual([(r["copy"], r["path"]) for r in notes["no-base"]["reads"]], [("own", None)])
        self.assertEqual([(r["via"], r["copy"]) for r in notes["peek"]["reads"]], [("shell", "other arm")])
        self.assertEqual(key["dropouts"], [{"arm": "baseline", "spec": "claude:sonnet-x", "error": "exit code 1"}])
        for label in (self.exp / "packet").iterdir():
            self.assertEqual(sorted(p.name for p in label.iterdir()), ["result.md", "transcript.md"])
            self.assertNotIn("user level", (label / "transcript.md").read_text())

    def test_audit_prints_one_row_per_label_and_hides_arm_and_model_until_unblinded(self):
        _, labels = self.build()
        blind = self.blind("audit", "--key", str(self.exp / "key.json"))
        self.assertEqual(blind.returncode, 0, blind.stderr)
        rows = blind.stdout.splitlines()
        self.assertEqual(rows[0].split()[:6], ["label", "skill", "loaded", "contaminated", "repeats", "skill"])
        self.assertEqual(len(rows), 1 + len(labels))
        for word in ("variant", "baseline", "opus", "sonnet", "gpt", "haiku", "dropout"):
            self.assertNotIn(word, blind.stdout)
        row = {line.split()[0]: line for line in rows[1:]}
        self.assertRegex(row[labels["skill-tool"]], r"notes\s+yes\s+no\s+-\s+own: SKILL\.md, references/style\.md$")
        self.assertRegex(row[labels["never"]], r"notes\s+no\s+no\s+4x gh pr view\s+-$")
        self.assertRegex(row[labels["codex"]], r"notes\s+yes\s+user level\s+-\s+own: SKILL\.md; user level: references/extra\.md$")
        self.assertRegex(row[labels["peek"]], r"notes\s+yes\s+other arm\s+-\s+other arm: SKILL\.md$")

        unblind = self.blind("audit", "--key", str(self.exp / "key.json"), "--unblind")
        self.assertEqual(unblind.returncode, 0, unblind.stderr)
        self.assertEqual(unblind.stdout.splitlines()[0].split()[:4], ["label", "arm", "model", "skill"])
        self.assertRegex(unblind.stdout, rf"(?m)^{labels['peek']}\s+baseline\s+claude:opus-x\s+notes\s+yes\s+other arm")
        self.assertIn("dropout: baseline claude:sonnet-x: exit code 1", unblind.stdout)

    def test_a_skill_call_with_no_base_directory_is_unresolved_when_a_user_install_was_visible(self):
        variant = self.arm("variant", [("bare", "claude:opus-x", lambda ws: claude_transcript(
            ("Skill", {"skill": "notes"}, "Launching skill: notes", False)), True)], shadow=False)
        proc = self.blind("pack", "--packet", str(self.exp / "packet"), "--key", str(self.exp / "key.json"), "--skill", "notes", variant)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        reads = json.loads((self.exp / "key.json").read_text())["labels"]["A"]["skills"]["notes"]["reads"]
        self.assertEqual([r["copy"] for r in reads], ["unresolved"])

    def test_a_slash_command_load_and_a_script_run_from_inside_the_skill_folder_count(self):
        def events(ws):
            found = claude_transcript(("Bash", {"command": "cd .agents/skills/notes && python3 scripts/tidy.py ../../../notes.txt"}, "ok", False))
            found[0]["slash_commands"] = ["notes", "compact"]
            return found
        variant = self.arm("variant", [("slash", "claude:opus-x", events, True)])
        (self.exp / "variant-runs" / "task.md").write_text("/notes tidy notes.txt, I'm going to bed\n")
        proc = self.blind("pack", "--packet", str(self.exp / "packet"), "--key", str(self.exp / "key.json"), "--skill", "notes", variant)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        notes = json.loads((self.exp / "key.json").read_text())["labels"]["A"]["skills"]["notes"]
        self.assertTrue(notes["loaded"])
        self.assertEqual([(r["via"], r["copy"], r["file"]) for r in notes["reads"]], [("slash", "own", "SKILL.md"), ("shell", "own", "scripts/tidy.py")])

    def test_a_prompt_that_only_mentions_the_skill_is_no_load(self):
        def events(ws):
            found = claude_transcript()
            found[0]["slash_commands"] = ["notes"]
            return found
        variant = self.arm("variant", [("mention", "claude:opus-x", events, True)])
        (self.exp / "variant-runs" / "task.md").write_text("Tidy notes.txt like /notes would\n")
        proc = self.blind("pack", "--packet", str(self.exp / "packet"), "--key", str(self.exp / "key.json"), "--skill", "notes", variant)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(json.loads((self.exp / "key.json").read_text())["labels"]["A"]["skills"]["notes"], {"loaded": False, "reads": []})


if __name__ == "__main__":
    unittest.main()
