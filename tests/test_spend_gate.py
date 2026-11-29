"""The spend gate: a script that spends money runs only after the user approved its price, enforced by guard's hook."""
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import textwrap
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
HOOK = ROOT / "skills" / "utils" / "autorun" / "scripts" / "autorun.py"
GUARD = ROOT / "skills" / "utils" / "guard" / "scripts" / "guard.py"
GUARD_SCRIPTS = GUARD.parent


class SpendGate(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.base = pathlib.Path(self.tmp.name)
        self.env = {**os.environ, "AUTORUN_HOME": str(self.base / "autorun"), "GUARD_HOME": str(self.base / "guard"),
                    "GUARD_SKILL_ROOTS": str(self.base / "skills"), "ORCHESTRATOR_HOME": str(self.base / "orchestrator"),
                    "GUARD_HEADLESS": "0"}
        for k in ("AUTORUN_RUN", "AUTORUN_DISABLE", "CURSOR_VERSION", "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "GUARD_SPEND_ESTIMATE"):
            self.env.pop(k, None)
        self.script = self.base / "paid.py"
        self.script.write_text(textwrap.dedent(f"""\
            #!/usr/bin/env python3
            # guard: spend-gate
            import sys
            sys.path.insert(0, {str(GUARD_SCRIPTS)!r})
            from guard_lib import spend
            if sys.argv[1] == "publish":
                spend.require(0, "publish", "push the page live", ask=True)
                print("PUBLISHED")
                raise SystemExit(0)
            usd = float(sys.argv[1])
            scope = sys.argv[2] if len(sys.argv) > 2 else None
            spend.require(usd, "DemoAPI", f"demo call {{usd}}", scope=scope, budget_usd=1.0 if scope else None)
            print("SPENT", usd)
            """))

    def tearDown(self):
        self.tmp.cleanup()

    def hook(self, command, agent="claude", tool="Bash", tool_input=None):
        payload = {"session_id": "s1", "cwd": self.tmp.name, "tool_name": tool, "tool_input": tool_input or {"command": command}}
        return self.run_hook(agent, "PreToolUse", payload)

    def say(self, prompt, agent="claude"):
        return self.run_hook(agent, "UserPromptSubmit", {"session_id": "s1", "cwd": self.tmp.name, "prompt": prompt})

    def run_hook(self, agent, event, payload):
        r = subprocess.run([sys.executable, str(HOOK), "hook", agent, event], input=json.dumps(payload), capture_output=True, text=True,
                           env=self.env)
        self.assertEqual(r.returncode, 0, r.stderr)
        errors = self.base / "autorun" / "errors.log"
        self.assertFalse(errors.exists(), errors.read_text() if errors.exists() else "")
        return json.loads(r.stdout)["hookSpecificOutput"] if r.stdout.strip() else None

    def pay(self, *args):
        return subprocess.run([sys.executable, str(self.script), *args], capture_output=True, text=True, env=self.env, cwd=self.tmp.name,
                              stdin=subprocess.DEVNULL)

    def denied(self, command, agent="claude"):
        out = self.hook(command, agent)
        self.assertEqual(out and out["permissionDecision"], "deny", command)
        return out["permissionDecisionReason"]

    def ticket(self, reason):
        return reason.split("\n   ok ")[1].split()[0]

    def test_a_paid_call_waits_for_the_users_own_message_and_runs_once(self):
        reason = self.denied(f"python3 {self.script} 0.5")
        self.assertIn("up to $0.50 on DemoAPI (demo call 0.5)", reason)
        self.assertNotEqual(self.pay("0.5").returncode, 0)
        approved = self.say(f"spend ok {self.ticket(reason)}")["additionalContext"]
        self.assertIn("approved up to $0.50 on DemoAPI", approved)
        self.assertIsNone(self.hook(f"python3 {self.script} 0.5"))
        self.assertIn("SPENT 0.5", self.pay("0.5").stdout)
        refused = self.pay("0.5")
        self.assertNotEqual(refused.returncode, 0)
        self.assertIn("needs the user's approval", refused.stderr)

    def test_a_free_action_marked_ask_also_waits_for_the_user(self):
        reason = self.denied(f"python3 {self.script} publish")
        self.assertIn("publish: push the page live", reason)
        self.assertNotEqual(self.pay("publish").returncode, 0)
        self.say(f"ok {self.ticket(reason)}")
        self.assertIsNone(self.hook(f"python3 {self.script} publish"))
        self.assertIn("PUBLISHED", self.pay("publish").stdout)

    def test_only_a_message_that_starts_with_the_approval_counts(self):
        ticket = self.ticket(self.denied(f"python3 {self.script} 0.5"))
        for prompt in (f"please spend ok {ticket}", f"here is a log:\nspend ok {ticket}", f"spend ok {ticket}abc", "spend ok"):
            self.say(prompt)
            self.assertEqual(self.hook(f"python3 {self.script} 0.5")["permissionDecision"], "deny", prompt)
        self.assertIn("no open spend ticket", self.say("spend ok 0123456789abcdef")["additionalContext"])

    def test_a_free_call_and_unrelated_commands_pass(self):
        self.assertIsNone(self.hook(f"python3 {self.script} 0"))
        self.assertIsNone(self.hook("ls -la"))
        self.assertIn("SPENT 0.0", self.pay("0").stdout)

    def test_a_relative_path_after_a_cd_is_priced_where_it_runs(self):
        self.denied(f"cd {self.base} && python3 paid.py 0.2")

    def test_redirections_belong_to_the_shell_not_the_script(self):
        self.assertIsNone(self.hook(f"python3 {self.script} 0 2>&1"))
        self.assertIn("up to $0.50 on DemoAPI", self.denied(f"python3 {self.script} 0.5 > out.log 2>&1"))

    def test_arguments_the_shell_fills_in_cannot_be_priced(self):
        self.assertIn("written out", self.denied(f'X=0.5; python3 {self.script} "$X"'))

    def test_a_call_that_fails_to_price_is_denied_with_its_error(self):
        self.assertIn("could not price", self.denied(f"python3 {self.script} not-a-number"))

    def test_an_approved_budget_covers_later_calls_in_its_scope_until_it_runs_out(self):
        reason = self.denied(f"python3 {self.script} 0.3 run1")
        self.assertIn("budget of $1.00 for run1", reason)
        self.say(f"spend ok {self.ticket(reason)}")
        self.assertIn("SPENT", self.pay("0.3", "run1").stdout)
        self.assertIsNone(self.hook(f"python3 {self.script} 0.5 run1"))
        self.assertIn("SPENT", self.pay("0.5", "run1").stdout)
        self.denied(f"python3 {self.script} 0.4 run1")
        self.denied(f"python3 {self.script} 0.1 run2")

    def test_every_agent_with_a_prompt_hook_uses_the_same_approval(self):
        reason = self.denied(f"python3 {self.script} 0.5", agent="codex")
        self.say(f"spend ok {self.ticket(reason)}", agent="codex")
        self.assertIsNone(self.hook(f"python3 {self.script} 0.5", agent="codex"))
        self.assertIn("SPENT 0.5", self.pay("0.5").stdout)

    def test_the_terminal_approval_refuses_a_shell_without_a_terminal(self):
        ticket = self.ticket(self.denied(f"python3 {self.script} 0.5"))
        listed = subprocess.run([sys.executable, str(GUARD), "spend", "list"], capture_output=True, text=True, env=self.env).stdout
        self.assertIn(ticket, listed)
        agent_try = subprocess.run([sys.executable, str(GUARD), "spend", "approve", ticket], capture_output=True, text=True, env=self.env,
                                   stdin=subprocess.DEVNULL)
        self.assertNotEqual(agent_try.returncode, 0)
        self.assertIn("only the user approves", agent_try.stderr)
        self.assertNotEqual(self.pay("0.5").returncode, 0)

    def test_the_agent_cannot_write_tickets(self):
        tickets = self.base / "guard" / "spend" / "tickets" / "x.json"
        out = self.hook("", tool="Write", tool_input={"file_path": str(tickets), "content": "{}"})
        self.assertEqual(out["permissionDecision"], "deny")
        for write in (f"echo '{{}}' > {tickets}", f"rm -f {tickets}", f"cp /tmp/forged.json {tickets}", f"sed -i '' s/pending/approved/ {tickets}",
                      f"bash -c 'echo x >> {tickets}'"):
            out = self.hook(write)
            self.assertEqual(out and out["permissionDecision"], "deny", write)
        for harmless in (f"cat {tickets}", f"ls {tickets.parent}", "python3 - <<'EOF'\nprint('tickets live in ~/.agents/guard/spend/')\nEOF",
                         "git commit -m 'document ~/.agents/guard/spend/ > tickets'"):
            self.assertIsNone(self.hook(harmless), harmless)

    def autonomous(self):
        env = {**self.env, "AUTORUN_BOUNDARY_PID": str(os.getppid())}
        r = subprocess.run([sys.executable, str(HOOK), "start", "--session", "claude:s1", "--done", "pages ship"], capture_output=True,
                           text=True, env=env, cwd=self.tmp.name)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)

    def guard(self, *args):
        return subprocess.run([sys.executable, str(GUARD), *args], capture_output=True, text=True, env=self.env, stdin=subprocess.DEVNULL)

    def test_an_autonomous_run_spends_within_the_daily_budget_without_asking(self):
        self.guard("spend", "daily-budget", "1")
        self.autonomous()
        self.assertIsNone(self.hook(f"python3 {self.script} 0.6"))
        self.assertIn("SPENT 0.6", self.pay("0.6").stdout)
        today = self.guard("spend", "today").stdout
        self.assertIn("spent $0.60 of the $1.00 daily budget", today)
        self.assertEqual(today.count("$0.60  autonomous"), 1, today)
        reason = self.denied(f"python3 {self.script} 0.5")
        self.assertIn("leaving $0.40", reason)
        self.assertIn("Do not ask the user and do not stop", reason)
        self.assertNotIn("\n   ok ", reason)
        self.assertIsNone(self.hook(f"python3 {self.script} 0.4"))

    def test_an_autonomous_run_without_a_daily_budget_spends_nothing(self):
        self.autonomous()
        reason = self.denied(f"python3 {self.script} 0.1")
        self.assertIn("no daily budget is set, so this run spends nothing", reason)
        self.assertIn("without paid calls", reason)
        self.assertIsNone(self.hook(f"python3 {self.script} 0"))

    def test_only_the_user_changes_the_daily_budget_and_never_mid_run(self):
        self.autonomous()
        self.assertIn("only the user changes the daily budget", self.denied(f"python3 {GUARD} spend daily-budget 50"))
        self.assertIsNone(self.hook(f"python3 {GUARD} spend daily-budget"))
        self.assertIsNone(self.hook(f"python3 {GUARD} spend today"))

    def test_a_spend_the_user_approved_counts_toward_the_day(self):
        self.guard("spend", "daily-budget", "1")
        reason = self.denied(f"python3 {self.script} 0.7")
        self.say(f"ok {self.ticket(reason)}")
        self.assertIn("SPENT 0.7", self.pay("0.7").stdout)
        self.assertIn("spent $0.70 of the $1.00 daily budget", self.guard("spend", "today").stdout)
        self.autonomous()
        self.assertIn("leaving $0.30", self.denied(f"python3 {self.script} 0.5"))

    def test_the_skill_copies_of_the_protocol_match_guards(self):
        canonical = (GUARD_SCRIPTS / "guard_lib" / "spend.py").read_text()
        copies = [p for p in ROOT.glob("skills/**/spend.py") if p.parent != GUARD_SCRIPTS / "guard_lib"]
        self.assertTrue(copies, "no skill vendors the spend gate yet")
        for copy in copies:
            self.assertEqual(copy.read_text(), canonical, f"{copy} drifted from guard's spend.py; copy it again")


if __name__ == "__main__":
    unittest.main()
