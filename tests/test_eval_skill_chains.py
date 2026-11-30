"""chains.py: find runs of same-kind calls over consecutive turns, the calls Batch in Code says belong in one script."""
import json
import pathlib
import subprocess
import sys
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "skills" / "skill-master" / "eval-skill" / "scripts" / "chains.py"
sys.path.insert(0, str(SCRIPT.parent))

import chains  # noqa: E402


def turn(msg_id, *calls, scope=None, sidechain=False):
    """One assistant message per call line, as Claude Code's project transcripts store a message with several calls."""
    return [{"type": "assistant", "parent_tool_use_id": scope, **({"isSidechain": True} if sidechain else {}),
             "message": {"id": msg_id, "content": [{"type": "tool_use", "id": f"{msg_id}-{i}", "name": name, "input": args}]}}
            for i, (name, args) in enumerate(calls)]


def bash(command):
    return ("Bash", {"command": command})


class ShellKind(unittest.TestCase):
    def test_a_command_is_known_by_its_program_and_the_script_or_subcommand_that_says_what_it_does(self):
        cases = {
            "cd /x && gh pr view 12 --json title": "gh pr view",
            "S=/tmp/x; cd /a && python3 tools/seo_data.py volume --keyword a": "python3 seo_data.py volume",
            "export A=1; git log --oneline -5": "git log",
            'g() { python3 /a/guard.py "$@" --session x; }; g todo list': "python3 guard.py todo",
            'a() { npx -y chrome-devtools-axi "$@"; }; a eval "() => 1"': "npx chrome-devtools-axi eval",
            "echo '{}' | python3 /p/hook_runtime.py hook claude Stop": "python3 hook_runtime.py hook",
            'echo "== logs"; tail -5 /x/log': "tail",
            "[ -f a ] && gh api repos/x/y/pulls": "gh api repos/x/y/pulls",
            "(cd /x && git show HEAD)": "git show",
            "# note\ncurl -s https://x | head": "curl",
            "FOO=1 timeout 30 python3 -m unittest tests.test_x": "python3 unittest",
            "python3 - <<'X'\nprint(1)\nX": "python3 -",
            "python3 <<EOF\nprint(1)\nEOF": "python3 -",
            "uv run pytest -q": "uv pytest",
        }
        for command, kind in cases.items():
            self.assertEqual(chains.shell_kind(command), kind, command)


class Runs(unittest.TestCase):
    def runs(self, events, **kw):
        return [(r["kind"], r["turns"], r["calls"], r["scope"]) for r in chains.runs(chains.turns_of(events), **kw)]

    def test_four_turns_of_one_kind_are_a_run_and_parallel_calls_in_one_turn_count_once(self):
        lookups = [e for n in range(4) for e in turn(f"m{n}", bash(f"gh pr view {n} --json title"))]
        self.assertEqual(self.runs(lookups), [("gh pr view", 4, 4, "main")])
        self.assertEqual(self.runs(lookups[:3]), [])
        parallel = turn("p", *[("Read", {"file_path": f"/x/{n}.py"}) for n in range(8)])
        self.assertEqual(self.runs(parallel), [])
        self.assertEqual(self.runs(turn("a", bash("gh pr view 1")) + turn("b", bash("gh pr view 2"), bash("gh pr view 3"))
                                   + turn("c", bash("gh pr view 4")) + turn("d", bash("gh pr view 5"))),
                         [("gh pr view", 4, 5, "main")])

    def test_a_turn_of_another_kind_ends_the_run_and_inline_scripts_and_planning_tools_never_count(self):
        broken = [e for n in range(3) for e in turn(f"m{n}", bash(f"gh pr view {n}"))] + turn("x", bash("git status")) \
            + [e for n in range(3) for e in turn(f"n{n}", bash(f"gh pr view {n}"))]
        self.assertEqual(self.runs(broken), [])
        mixed = [e for n in range(4) for e in turn(f"m{n}", bash("gh pr view 1"), bash("git log -1"))]
        self.assertEqual(self.runs(mixed), [])
        inline = [e for n in range(5) for e in turn(f"m{n}", bash(f"python3 - <<'X'\nprint({n})\nX"))]
        self.assertEqual(self.runs(inline), [])
        planning = [e for n in range(5) for e in turn(f"m{n}", ("TodoWrite", {"todos": []}))]
        self.assertEqual(self.runs(planning), [])
        greps = [e for n in range(4) for e in turn(f"m{n}", bash(f"grep -rn pattern{n} src"))]
        self.assertEqual(self.runs(greps, ignored=chains.IGNORED | {"grep"}), [])
        self.assertEqual(self.runs(greps, min_turns=5), [])

    def test_each_subagent_is_its_own_sequence(self):
        events = []
        for n in range(4):
            events += turn(f"lead{n}", bash(f"gh pr view {n}"))
            events += turn(f"sub{n}", ("mcp__shop__get_order", {"id": n}), scope="toolu_agent")
        self.assertEqual(sorted(self.runs(events)), [("gh pr view", 4, 4, "main"), ("mcp__shop__get_order", 4, 4, "toolu_agent")])
        side = [e for n in range(4) for e in turn(f"s{n}", ("WebFetch", {"url": f"https://x/{n}"}), sidechain=True)]
        self.assertEqual(self.runs(side), [("WebFetch", 4, 4, "sidechain")])

    def test_codex_commands_each_take_a_turn_and_their_shell_wrapper_is_looked_through(self):
        events = [{"type": "item.completed", "item": {"type": "command_execution", "command": f"/bin/zsh -lc 'gh pr view {n}'"}}
                  for n in range(4)]
        events.append({"type": "item.completed", "item": {"type": "agent_message", "text": "done"}})
        self.assertEqual(self.runs(events), [("gh pr view", 4, 4, "main")])


def result(msg_id, text, i=0):
    return {"type": "user", "message": {"role": "user", "content": [{"type": "tool_result", "tool_use_id": f"{msg_id}-{i}", "content": text}]}}


def step(msg_id, call, output):
    return [*turn(msg_id, call), result(msg_id, output)]


class Relays(unittest.TestCase):
    def relays(self, events, **kw):
        return [(r["kind"], r["turns"], r["first_turn"]) for r in chains.relays(events, **kw)]

    def test_calls_that_only_carry_the_last_result_into_the_next_call_are_a_relay(self):
        events = (step("a", bash("gh pr list --state merged"), "#4821 Fix login\n#4822 Add search")
                  + step("b", bash("gh pr view 4821 --json body"), '{"body": "Closes LIN-7731"}')
                  + step("c", ("mcp__linear__get_issue", {"id": "LIN-7731"}), "url: https://linear.app/acme/issue/LIN-7731/login")
                  + step("d", ("WebFetch", {"url": "https://linear.app/acme/issue/LIN-7731/login", "prompt": "summary"}), "Login fails on Safari"))
        self.assertEqual(self.relays(events), [("relay: gh pr list > gh pr view > mcp__linear__get_issue > WebFetch", 4, 1)])
        self.assertEqual(self.relays(events[:6]), [])

    def test_exploring_files_and_calls_that_carry_nothing_are_not_relays(self):
        exploring = (step("a", ("Grep", {"pattern": "login"}), "src/auth/login42.ts:10: export function login")
                     + step("b", ("Read", {"file_path": "src/auth/login42.ts"}), "export function login() {}")
                     + step("c", bash("sed -n 1,40p src/auth/login42.ts"), "export function login() {}")
                     + step("d", ("Edit", {"file_path": "src/auth/login42.ts"}), "ok"))
        self.assertEqual(self.relays(exploring), [])
        unrelated = (step("a", bash("gh pr list"), "#4821 Fix login") + step("b", bash("git log -3"), "abc1234 x")
                     + step("c", ("WebSearch", {"query": "safari login"}), "results") + step("d", bash("npm test"), "ok"))
        self.assertEqual(self.relays(unrelated), [])

    def test_a_run_of_one_kind_is_left_to_runs(self):
        events = [e for n in range(4) for e in step(f"m{n}", bash(f"gh run view {9000 + n}"), f"next run {9001 + n}")]
        self.assertEqual(self.relays(events), [])

    def test_codex_commands_relay_through_their_output(self):
        def command(n, cmd, out):
            return {"type": "item.completed", "item": {"id": f"i{n}", "type": "command_execution", "command": f"/bin/zsh -lc \"{cmd}\"",
                                                        "aggregated_output": out, "exit_code": 0, "status": "completed"}}
        events = [command(0, "gh run list --limit 1", "run 77123456 failed"), command(1, "gh run view 77123456 --log-failed", "job 88123 at ab12cd34ef"),
                  command(2, "git show ab12cd34ef --stat", "built by job 88123: api/v2/users.ts"), command(3, "curl -s https://ci.example/job/88123", "ok")]
        self.assertEqual(self.relays(events), [("relay: gh run list > gh run view > git show > curl", 4, 1)])


class Cli(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dir = pathlib.Path(self.tmp.name)
        events = [e for n in range(5) for e in turn(f"m{n}", bash(f"gh pr view {n} --json title"))]
        (self.dir / "loops.jsonl").write_text("".join(json.dumps(e) + "\n" for e in events))
        (self.dir / "clean.jsonl").write_text("".join(json.dumps(e) + "\n" for e in turn("only", bash("git status"))))

    def chains(self, *args):
        return subprocess.run([sys.executable, str(SCRIPT), *map(str, args)], capture_output=True, text=True)

    def test_it_prints_each_run_with_examples_writes_every_call_and_gates_on_check(self):
        out = self.dir / "report.json"
        r = self.chains(self.dir, "--out", out, "--check")
        self.assertEqual(r.returncode, 1, r.stderr)
        self.assertIn("loops.jsonl: 1 run of 4+ same-kind or relaying turns", r.stdout)
        self.assertIn("  turns 1-5: 5 turns, 5 calls of gh pr view\n    gh pr view 0 --json title\n    gh pr view 1 --json title\n", r.stdout)
        self.assertNotIn("clean.jsonl", r.stdout)
        report = json.loads(out.read_text())
        self.assertEqual(len(next(iter(report.values()))[0]["examples"]), 5)
        self.assertEqual(self.chains(self.dir / "clean.jsonl", "--check").returncode, 0)

    def test_it_reads_a_list_of_transcripts(self):
        listing = self.dir / "list.txt"
        listing.write_text(f"{self.dir / 'loops.jsonl'}\n\n{self.dir / 'clean.jsonl'}\n")
        r = self.chains("--files-from", listing)
        self.assertIn("1 run found", r.stdout)
        self.assertEqual(self.chains().returncode, 2)


if __name__ == "__main__":
    unittest.main()
