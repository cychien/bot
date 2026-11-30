import importlib.util
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import textwrap
import time
import unittest

SCRIPT = pathlib.Path(__file__).resolve().parents[1] / "skills/skill-master/create-skill/scripts/trigger.py"
spec = importlib.util.spec_from_file_location("trigger", SCRIPT)
trigger = importlib.util.module_from_spec(spec)
spec.loader.exec_module(trigger)

FAKE_AGENT = textwrap.dedent('''\
    #!{python}
    import json, os, sys, time
    query = sys.stdin.read()
    cwd = os.getcwd()
    with open(os.path.join(os.environ["FAKE_LOG"], f"{{os.getpid()}}.json"), "w") as f:
        json.dump({{"argv": sys.argv, "stdin": query, "cwd": cwd, "home": os.environ.get("HOME"),
                    "boundary": os.environ.get("AUTORUN_BOUNDARY_PID"), "autorun_run": os.environ.get("AUTORUN_RUN"),
                    "installed": open(".claude/skills/notes/SKILL.md").read() if os.path.exists(".claude/skills/notes/SKILL.md") else None,
                    "home_skills": sorted(os.listdir(os.path.expanduser("~/.claude/skills"))) if os.path.isdir(os.path.expanduser("~/.claude/skills")) else None,
                    "files": sorted(os.listdir(cwd))}}, f)
    emit = lambda e: print(json.dumps(e), flush=True)
    skill = os.path.join(cwd, ".agents/skills/notes/SKILL.md")
    if os.path.basename(sys.argv[0]) == "codex":
        emit({{"type": "thread.started", "thread_id": "t-1"}})
        emit({{"type": "turn.started"}})
        if "LOAD" in query:
            emit({{"type": "item.completed", "item": {{"id": "item_0", "type": "command_execution", "command": "/bin/zsh -lc \\"sed -n '1,200p' /nowhere/.agents/skills/notes/SKILL.md\\"", "aggregated_output": "sed: No such file", "exit_code": 1, "status": "failed"}}}})
            emit({{"type": "item.completed", "item": {{"id": "item_1", "type": "command_execution", "command": f"/bin/zsh -lc \\"sed -n '1,200p' {{skill}}\\"", "aggregated_output": "---", "exit_code": 0, "status": "completed"}}}})
            time.sleep(30)
        emit({{"type": "item.completed", "item": {{"id": "item_2", "type": "agent_message", "text": "Done."}}}})
        emit({{"type": "turn.completed", "usage": {{}}}})
        sys.exit(0)
    session = {{"session_id": "s-1", "parent_tool_use_id": None}}
    emit({{"type": "system", "subtype": "init", "cwd": cwd, "session_id": "s-1", "tools": ["Bash", "Read", "Skill"], "model": "m"}})
    def call(n, name, args, result, is_error=False):
        emit({{"type": "assistant", "message": {{"id": f"msg_{{n}}", "type": "message", "role": "assistant", "model": "m",
              "content": [{{"type": "tool_use", "id": f"toolu_{{n}}", "name": name, "input": args}}]}}, **session}})
        emit({{"type": "user", "message": {{"role": "user", "content": [{{"tool_use_id": f"toolu_{{n}}", "type": "tool_result", "content": result, "is_error": is_error}}]}}, **session}})
    call(0, "Bash", {{"command": "ls -la", "description": "List files"}}, "total 0")
    if "MISSING" in query:
        call(1, "Read", {{"file_path": "/nowhere/.agents/skills/notes/SKILL.md"}}, "File does not exist.", True)
    if "SKILL-TOOL" in query:
        call(2, "Skill", {{"skill": "notes"}}, "Launching skill: notes")
        emit({{"type": "user", "message": {{"role": "user", "content": [{{"type": "text", "text": f"Base directory for this skill: {{cwd}}/.claude/skills/notes\\n\\n# Notes"}}]}}, "isSynthetic": True, **session}})
        time.sleep(30)
    if "READ" in query:
        call(3, "Read", {{"file_path": skill}}, "     1\\t---")
        time.sleep(30)
    if "SHELL" in query:
        call(4, "Bash", {{"command": "cat .claude/skills/notes/SKILL.md | head -40"}}, "---")
        time.sleep(30)
    if "HANG" in query:
        time.sleep(30)
    if "LIMIT" in query:
        emit({{"type": "result", "subtype": "success", "is_error": True, "result": "You've hit your session limit", **session}})
        sys.exit(1)
    if "TURNS" in query:
        emit({{"type": "result", "subtype": "error_max_turns", "is_error": True, "num_turns": 10, **session}})
        sys.exit(1)
    emit({{"type": "assistant", "message": {{"id": "msg_9", "type": "message", "role": "assistant", "model": "m", "content": [{{"type": "text", "text": "Here you go."}}]}}, **session}})
    emit({{"type": "result", "subtype": "success", "is_error": False, "result": "Here you go.", "num_turns": 2, **session}})
''')

SKILL = "---\nname: notes\ndescription: {description}\n---\n\n# Notes\n"


def git(cwd, *args):
    subprocess.run(["git", "-C", str(cwd), *args], check=True, capture_output=True)


class Harness(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = pathlib.Path(self.tmp.name)
        bin_dir = self.root / "bin"
        bin_dir.mkdir()
        for name in ("claude", "codex"):
            path = bin_dir / name
            path.write_text(FAKE_AGENT.format(python=sys.executable))
            path.chmod(0o755)
        self.log = self.root / "log"
        self.log.mkdir()
        self.home = self.root / "home"
        (self.home / ".claude" / "skills").mkdir(parents=True)
        self.env = {**os.environ, "PATH": f"{bin_dir}{os.pathsep}{os.environ['PATH']}", "FAKE_LOG": str(self.log),
                    "HOME": str(self.home), "AUTORUN_RUN": "outer-run", "CODEX_HOME": str(self.home / ".codex"),
                    "GIT_AUTHOR_NAME": "Dev", "GIT_AUTHOR_EMAIL": "dev@example.com",
                    "GIT_COMMITTER_NAME": "Dev", "GIT_COMMITTER_EMAIL": "dev@example.com"}
        self.project = self.root / "shop"
        installed = self.project / ".agents" / "skills" / "notes"
        installed.mkdir(parents=True)
        (installed / "SKILL.md").write_text(SKILL.format(description="Old description."))
        (self.project / ".claude" / "skills").mkdir(parents=True)
        (self.project / ".claude" / "skills" / "notes").symlink_to("../../.agents/skills/notes")
        (self.project / "app.py").write_text("print('hi')\n")
        git(self.project, "init", "-q", "-b", "main")
        git(self.project, "add", "-A")
        git(self.project, "-c", "user.name=Dev", "-c", "user.email=dev@example.com", "commit", "-qm", "Start the shop")
        (self.project / "draft.md").write_text("uncommitted\n")
        self.draft = self.root / "drafts" / "notes"
        self.draft.mkdir(parents=True)
        (self.draft / "SKILL.md").write_text(SKILL.format(description="New description. Use it for notes."))
        (self.draft / "references").mkdir()
        (self.draft / "references" / "style.md").write_text("style\n")

    def tearDown(self):
        self.tmp.cleanup()

    def run_trigger(self, queries, *extra, cwd=None, skill=None):
        path = self.root / f"queries-{time.monotonic_ns()}.json"
        path.write_text(json.dumps([{"query": q, "trigger": t} for q, t in queries]))
        out = self.root / f"out-{time.monotonic_ns()}"
        proc = subprocess.run([sys.executable, str(SCRIPT), "--skill", str(skill or self.draft), "--queries", str(path),
                               "--out", str(out), "--runs", "2", *extra],
                              cwd=cwd or self.project, env=self.env, capture_output=True, text=True, timeout=120)
        results = json.loads((out / "results.json").read_text()) if (out / "results.json").exists() else None
        return proc, results, out

    def calls(self):
        return [json.loads(p.read_text()) for p in sorted(self.log.glob("*.json"))]


class Claude(Harness):
    def test_every_way_of_loading_counts_and_each_query_gets_a_row(self):
        start = time.time()
        proc, results, out = self.run_trigger([("SKILL-TOOL write meeting notes", True), ("READ notes please", True),
                                               ("SHELL summarize notes", True), ("fix the build", False),
                                               ("TURNS refactor app.py", False)])
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertLess(time.time() - start, 25, "a run that loaded the skill must stop at once")
        rows = proc.stdout.splitlines()
        self.assertEqual(rows[0].split(), ["#", "should", "loaded", "verdict", "query"])
        self.assertEqual([r.split()[1:4] for r in rows[1:6]],
                         [["yes", "2/2", "pass"]] * 3 + [["no", "0/2", "pass"]] * 2)
        self.assertIn("should trigger: 6/6 runs loaded notes; should not: 0/4 runs loaded it", proc.stdout)
        self.assertIn("queries: 5 pass, 0 flaky, 0 FAIL; run errors: 0", proc.stdout)
        self.assertIn(str(out / "results.json"), proc.stdout)
        vias = [r["loads"][0]["via"] for q in results["queries"][:3] for r in q["runs"]]
        self.assertEqual(vias, ["skill"] * 2 + ["read"] * 2 + ["shell"] * 2)
        self.assertEqual(sorted(p.name for p in out.glob("*.jsonl")), sorted(f"q{q}-r{r}.jsonl" for q in range(1, 6) for r in (1, 2)))

    def test_each_run_sees_only_the_skill_under_test_in_a_private_copy_of_the_project(self):
        before = subprocess.run(["git", "-C", str(self.project), "status", "--porcelain"], capture_output=True, text=True).stdout
        proc, _, _ = self.run_trigger([("fix the build", False)])
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        calls = self.calls()
        self.assertEqual(len(calls), 2)
        for call in calls:
            self.assertEqual(call["stdin"], "fix the build")
            self.assertRegex(call["cwd"], r"^(/private)?/tmp/[0-9a-f]{8}/shop$")
            self.assertIn("New description.", call["installed"])
            self.assertIn("draft.md", call["files"])
            self.assertIsNotNone(call["boundary"])
            self.assertIsNone(call["autorun_run"])
            self.assertIn("--max-turns", call["argv"])
            self.assertFalse(os.path.exists(call["cwd"]), "workspaces are removed after the run")
        self.assertNotEqual(calls[0]["cwd"], calls[1]["cwd"])
        after = subprocess.run(["git", "-C", str(self.project), "status", "--porcelain"], capture_output=True, text=True).stdout
        self.assertEqual(before, after)
        self.assertIn("Old description.", (self.project / ".agents/skills/notes/SKILL.md").read_text())

    def test_a_user_level_install_of_the_skill_is_hidden_and_the_rest_stay(self):
        for name in ("notes", "other"):
            (self.home / ".claude" / "skills" / name).mkdir()
        proc, _, _ = self.run_trigger([("fix the build", False)])
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        for call in self.calls():
            self.assertNotEqual(call["home"], str(self.home))
            self.assertEqual(call["home_skills"], ["other"])

    def test_misses_and_false_triggers_fail_and_mixed_runs_are_flaky(self):
        proc, results, _ = self.run_trigger([("MISSING then plain answer", True), ("READ notes", False)])
        self.assertEqual(proc.returncode, 1)
        self.assertEqual([q["verdict"] for q in results["queries"]], ["FAIL", "FAIL"])
        self.assertEqual(results["queries"][0]["runs"][0]["status"], "not loaded")
        query = {"trigger": True, "runs": [{"status": "loaded"}, {"status": "not loaded"}, {"status": "error"}]}
        self.assertEqual(trigger.verdict(query), "flaky")
        self.assertEqual((query["loaded"], query["finished"]), (1, 2))

    def test_a_failed_run_is_an_error_not_a_miss(self):
        proc, results, _ = self.run_trigger([("LIMIT anything", True)])
        self.assertEqual(proc.returncode, 1)
        self.assertEqual(results["queries"][0]["verdict"], "error")
        self.assertEqual(results["queries"][0]["runs"][0]["error"], "You've hit your session limit")
        self.assertIn("run errors: 2", proc.stdout)
        self.assertIn("You've hit your session limit", proc.stdout)

    def test_a_run_that_outlives_the_timeout_stops_and_counts_as_not_loaded(self):
        start = time.time()
        proc, results, _ = self.run_trigger([("HANG on this", False)], "--timeout", "2")
        self.assertLess(time.time() - start, 25)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertEqual([r.get("timed_out") for r in results["queries"][0]["runs"]], [True, True])

    def test_outside_a_git_repo_each_run_gets_an_empty_directory_with_the_skill(self):
        plain = self.root / "plain"
        plain.mkdir()
        proc, _, _ = self.run_trigger([("fix the build", False)], cwd=plain)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertEqual(self.calls()[0]["files"], [".agents", ".claude"])
        self.assertIn("New description.", self.calls()[0]["installed"])

    def test_a_manual_only_skill_is_refused(self):
        (self.draft / "SKILL.md").write_text("---\nname: notes\ndescription: x\ndisable-model-invocation: true\n---\n")
        proc, results, _ = self.run_trigger([("fix the build", False)])
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("disable-model-invocation", proc.stderr)
        self.assertEqual(self.calls(), [])

    def test_it_refuses_to_start_inside_another_isolated_run(self):
        self.env = {**self.env, "AUTORUN_BOUNDARY_PID": "1"}
        proc, results, out = self.run_trigger([("fix the build", False)])
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("inside another isolated run", proc.stderr)
        self.assertEqual((self.calls(), out.exists()), ([], False))

    def test_bad_queries_name_the_item(self):
        path = self.root / "bad.json"
        path.write_text(json.dumps([{"query": "ok", "trigger": True}, {"query": "no flag"}]))
        proc = subprocess.run([sys.executable, str(SCRIPT), "--skill", str(self.draft), "--queries", str(path), "--out", str(self.root / "o")],
                              cwd=self.project, env=self.env, capture_output=True, text=True)
        self.assertIn("item 2", proc.stderr)


class Codex(Harness):
    def test_a_successful_shell_read_counts_and_a_failed_one_does_not(self):
        proc, results, _ = self.run_trigger([("LOAD notes", True), ("fix the build", False)], "--agent", "codex")
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        loads = results["queries"][0]["runs"][0]["loads"]
        self.assertEqual(len(loads), 1)
        self.assertRegex(loads[0]["path"], r"/[0-9a-f]{8}/shop/\.agents/skills/notes/SKILL\.md$")

    def test_user_level_installs_are_disabled_by_path(self):
        user = self.home / ".agents" / "skills" / "notes"
        user.mkdir(parents=True)
        (user / "SKILL.md").write_text(SKILL.format(description="Installed."))
        (self.home / ".codex").mkdir()
        (self.home / ".codex" / "config.toml").write_text('[[skills.config]]\npath = "/x/SKILL.md"\nenabled = false\n')
        proc, _, _ = self.run_trigger([("fix the build", False)], "--agent", "codex", "--model", "gpt-x")
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        argv = self.calls()[0]["argv"]
        config = argv[argv.index("-c", argv.index("sandbox_workspace_write.network_access=true")) + 1]
        self.assertIn('{path="/x/SKILL.md",enabled=false}', config)
        self.assertIn(f'{{path="{user / "SKILL.md"}",enabled=false}}', config)
        self.assertEqual(argv[argv.index("-m") + 1], "gpt-x")


class Detection(unittest.TestCase):
    def events(self, *calls):
        out = []
        for n, (tool, args, is_error) in enumerate(calls):
            out.append({"type": "assistant", "message": {"content": [{"type": "tool_use", "id": f"t{n}", "name": tool, "input": args}]}})
            out.append({"type": "user", "message": {"content": [{"type": "tool_result", "tool_use_id": f"t{n}", "content": "x", "is_error": is_error}]}})
        return out

    def test_only_the_named_skill_and_its_installed_copies_count(self):
        miss = self.events(("Skill", {"skill": "notes-pro"}, False), ("Read", {"file_path": "/repo/skills/eng/notes/SKILL.md"}, False),
                           ("Read", {"file_path": "/w/.agents/skills/notes/references/a.md"}, False),
                           ("Bash", {"command": "ls .agents/skills/my-notes/SKILL.md"}, False),
                           ("Skill", {"skill": "notes"}, True))
        self.assertEqual(trigger.skill_loads(miss, "claude", "notes"), [])
        hit = self.events(("Skill", {"skill": "plugin:notes"}, False), ("Bash", {"command": "sed -n 1,80p '/w/.claude/skills/notes/SKILL.md'"}, False))
        self.assertEqual(trigger.skill_loads(hit, "claude", "notes"),
                         [{"via": "skill", "path": None}, {"via": "shell", "path": "/w/.claude/skills/notes/SKILL.md"}])

    def test_a_call_with_no_result_yet_does_not_count(self):
        events = self.events(("Read", {"file_path": "/w/.agents/skills/notes/SKILL.md"}, False))[:1]
        self.assertEqual(trigger.skill_loads(events, "claude", "notes"), [])


if __name__ == "__main__":
    unittest.main()
