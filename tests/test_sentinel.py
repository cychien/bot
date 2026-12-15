"""The sentinel skill: background waits that cost no tokens and wake the lead exactly when it has to act."""
import contextlib
import io
import json
import os
import pathlib
import shlex
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[1]
SENTINEL = ROOT / "skills" / "shared" / "sentinel" / "scripts" / "sentinel.py"
sys.path.insert(0, str(SENTINEL.parent))


FAKE_AGENT = """\
import json, os, subprocess, sys, time
spec = json.loads(sys.argv[1])
d = spec["dir"]

def publish(name, value):
    with open(os.path.join(d, name + ".tmp"), "w") as f:
        f.write(json.dumps(value))
    os.replace(os.path.join(d, name + ".tmp"), os.path.join(d, name))

jobs = {}
for name, command in spec["jobs"].items():
    out = open(os.path.join(d, name + ".out"), "w")
    jobs[name] = subprocess.Popen(["/bin/sh", "-c", command + "\\nexit $?"], stdout=out, stderr=subprocess.STDOUT,
                                  start_new_session=True).pid
publish("jobs.json", jobs)
while not os.path.exists(os.path.join(d, "go")):
    time.sleep(0.05)
for i, watch in enumerate(spec["watch"]):
    dog = subprocess.Popen(["/bin/sh", "-c", watch + "\\nexit $?"], stdout=open(os.path.join(d, f"watch{i}.out"), "w"),
                           stderr=subprocess.STDOUT)
    publish(f"watch{i}.pid", dog.pid)
    if i + 1 < len(spec["watch"]):
        time.sleep(1)
publish("exit.json", dog.wait())
time.sleep(600)
"""


class Harness:
    """A fake agent (a process that is not a shell) that runs each job in a shell of its own, with its output in a file, the
    way an agent harness runs background jobs, then starts each sentinel the same way."""

    @staticmethod
    def scenario(tmp, jobs, watch):
        d = pathlib.Path(tmp)
        env = {**os.environ, "SENTINEL_HOME": str(d / "sentinel")}
        env.pop("CLAUDE_CODE_SESSION_ID", None)
        (d / "agent.py").write_text(FAKE_AGENT)
        spec = {"dir": str(d), "jobs": jobs, "watch": watch}
        agent = subprocess.Popen([sys.executable, str(d / "agent.py"), json.dumps(spec)], env=env, start_new_session=True,
                                 stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        pids = {}
        try:
            pids = json.loads(wait_for(d / "jobs.json"))
        except BaseException:
            Harness.end(agent, pids)
            raise
        (d / "go").touch()
        return agent, pids, env

    @staticmethod
    def end(agent, pids):
        for pid in [*pids.values(), agent.pid]:
            with contextlib.suppress(OSError):
                os.killpg(pid, signal.SIGKILL)
        agent.wait()


class Identity(unittest.TestCase):
    """A sentinel with a faked process table: what it does when ps fails, and whom its record names."""

    def setUp(self):
        from sentinel_lib import change, procs, records
        self.change, self.procs, self.records = change, procs, records
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.enterContext(mock.patch.dict(os.environ, SENTINEL_HOME=tmp.name))
        self.record = records.folder("claude:w3") / "ci.pid"

    def ps(self, *rows):
        """A ps run that lists rows of (pid, ppid, seconds since start, command), this process included."""
        out = "".join(f"{pid} {ppid} {age // 60:02d}:{age % 60:02d} 0:00.01 {command}\n" for pid, ppid, age, command in rows)
        return subprocess.CompletedProcess(["ps"], 0, out, "")

    def tree(self, other):
        """An agent (100) with a shell (200) running this process as a sentinel, beside other."""
        return self.ps((100, 1, 600, "/usr/local/bin/agent"), (200, 100, 300, "-zsh"),
                       (os.getpid(), 200, 1, "python3 sentinel.py until --label ci --session claude:w3 -- true"), other)

    def write(self, **fields):
        self.record.parent.mkdir(parents=True, exist_ok=True)
        self.record.write_text(json.dumps({"pid": 300, "session": "claude:w3", "label": "ci", "agent": 100, "since": 0, **fields}))

    def test_a_failed_ps_is_unknown_never_no_processes(self):
        for failure in (FileNotFoundError("ps"), subprocess.CompletedProcess(["ps"], 1, "", "ps: sysctl failed")):
            with mock.patch.object(self.procs.subprocess, "run", side_effect=[failure]), self.assertRaises(self.procs.Unseen):
                self.procs.table()

    def test_a_ps_failure_during_the_claim_never_takes_over_a_live_sentinels_record(self):
        self.write(token="t-other")
        before = self.record.read_text()
        other = (300, 200, 50, "python3 sentinel.py until --label ci --session claude:w3 --token t-other -- true")
        with mock.patch.object(self.procs.subprocess, "run", side_effect=[self.tree(other), FileNotFoundError("ps")]), \
                contextlib.redirect_stdout(io.StringIO()) as out:
            self.assertEqual(self.change.run("claude:w3", "t-me", ["true"], self.change.UNTIL, label="ci"), self.change.NO_AGENT)
        self.assertIn("cannot tell whether this sentinel already runs; nothing started", out.getvalue())
        self.assertEqual(self.record.read_text(), before)

    def test_a_record_is_trusted_and_signaled_only_for_the_sentinel_whose_command_line_carries_its_token(self):
        now, mine = time.time(), "python3 sentinel.py until --session claude:w3 --token t-mine -- true"

        def table(command):
            return mock.patch.object(self.procs, "table", return_value={300: self.procs.Process(300, 200, now - 50, 0.0, command)})

        def ps(command):
            listed = subprocess.CompletedProcess(["ps"], 0, f"{command}\n", "") if command else subprocess.CompletedProcess(["ps"], 1, "", "")
            return mock.patch.object(self.procs.subprocess, "run", return_value=listed)

        def no_pidfd():
            return mock.patch.object(self.procs.os, "pidfd_open", side_effect=OSError(38, "Function not implemented"), create=True)
        cases = {"a pid reused within seconds by another session's watchdog":
                 (dict(started=now - 50, token="t-mine"), "python3 sentinel.py until --session claude:other --token t-other -- true"),
                 "the same pid and start with another token": (dict(started=now - 50, token="t-mine"), mine.replace("t-mine", "t-old")),
                 "a token that is only a prefix of the live one": (dict(started=now - 50, token="t-mi"), mine),
                 "a record of another session": (dict(started=now - 50, token="t-mine", session="claude:other"), mine),
                 "a record that names no token": (dict(started=now - 50), mine)}
        for case, (fields, command) in cases.items():
            self.write(**fields)
            with table(command), ps(command), no_pidfd(), mock.patch.object(self.records.os, "kill") as kill:
                self.assertIsNone(self.records.alive("claude:w3", "ci"), case)
                self.assertIsNone(self.records.stop("claude:w3", "ci"), case)
                kill.assert_not_called()
        self.write(started=now - 50, token="t-mine")
        for case, then in {"the pid changed hands between the check and the signal": "sleep 60",
                           "the sentinel ended between the check and the signal": None}.items():
            with table(mine), ps(then), no_pidfd(), mock.patch.object(self.records.os, "kill") as kill:
                self.assertIsNone(self.records.stop("claude:w3", "ci"), case)
                kill.assert_not_called()
        with table(mine), ps(mine), no_pidfd(), mock.patch.object(self.records.os, "kill") as kill:
            self.assertEqual(self.records.alive("claude:w3", "ci")["pid"], 300)
            self.assertEqual(self.records.stop("claude:w3", "ci"), 300)
            kill.assert_called_once_with(300, signal.SIGTERM)
        for failing in (mock.patch.object(self.procs, "table", side_effect=self.procs.Unseen("ps failed")),
                        mock.patch.object(self.procs.subprocess, "run", side_effect=FileNotFoundError("ps"))):
            with table(mine), failing, no_pidfd(), mock.patch.object(self.records.os, "kill") as kill, self.assertRaises(self.procs.Unseen):
                self.records.stop("claude:w3", "ci")
            kill.assert_not_called()

    def test_where_pidfds_exist_the_signal_goes_through_one_opened_before_the_command_line_is_read(self):
        calls = mock.Mock()
        calls.pidfd_open.side_effect = lambda _: os.open(os.devnull, os.O_RDONLY)
        calls.command.return_value = "python3 sentinel.py until --token t-mine"
        with mock.patch.object(self.procs.os, "pidfd_open", calls.pidfd_open, create=True), \
                mock.patch.object(self.procs.signal, "pidfd_send_signal", calls.send, create=True), \
                mock.patch.object(self.procs, "command", calls.command), mock.patch.object(self.procs.os, "kill", calls.kill):
            self.assertTrue(self.procs.signal_if(4242, lambda command: command.endswith("--token t-mine"), signal.SIGTERM))
            self.assertFalse(self.procs.signal_if(4242, lambda command: command.endswith("--token t-other"), signal.SIGTERM))
        self.assertEqual([name for name, *_ in calls.mock_calls], ["pidfd_open", "command", "send", "pidfd_open", "command"])
        calls.kill.assert_not_called()


class Conditions(unittest.TestCase):
    """When change and until count a result: it must hold for --confirm checks in a row, so one flaky call wakes nobody."""

    def results(self, mode, sequence, codes=(0,), confirm=2):
        from sentinel_lib import change
        watch = change.Watch(mode, codes, confirm)
        return [watch.met(change.Result(code, out, "")) for code, out in sequence]

    def test_change_needs_a_steady_start_and_a_steady_new_result(self):
        pending, done, blip = (8, "pending"), (0, "pass"), (1, "network error")
        self.assertEqual(self.results("change", [pending, pending, done, done]), [False, False, False, True])
        self.assertEqual(self.results("change", [pending, pending, blip, pending, done, done]), [False] * 5 + [True])
        self.assertEqual(self.results("change", [blip, pending, pending, done, done]), [False] * 4 + [True],
                         "a flaky first call is not taken as the starting point")
        self.assertEqual(self.results("change", [pending, pending, blip, done, done]), [False] * 4 + [True])

    def test_until_counts_hits_in_a_row_whatever_they_print(self):
        self.assertEqual(self.results("until", [(8, "a"), (0, "b"), (0, "c")]), [False, False, True])
        self.assertEqual(self.results("until", [(0, "a"), (8, "b"), (0, "c")]), [False, False, False])
        self.assertEqual(self.results("until", [(1, "failed")], codes=(0, 1), confirm=1), [True])


class Waits(unittest.TestCase):
    """change and until on real processes, started by a fake agent the way an agent starts a background job."""

    def run_sentinel(self, tmp, args, jobs=None):
        sentinel = f"{shlex.quote(sys.executable)} {shlex.quote(str(SENTINEL))} {args}"
        agent, pids, _ = Harness.scenario(tmp, jobs or {"idle": "sleep 30"}, watch=[sentinel])
        self.addCleanup(Harness.end, agent, pids)
        code = json.loads(wait_for(pathlib.Path(tmp) / "exit.json"))
        return code, (pathlib.Path(tmp) / "watch0.out").read_text(), agent, pids

    def test_change_wakes_the_lead_with_what_changed(self):
        with tempfile.TemporaryDirectory() as tmp:
            state = pathlib.Path(tmp) / "ci"
            state.write_text("pending\n")
            code, out, *_ = self.run_sentinel(tmp, f"change --every 0.2 --session claude:c1 -- cat {state}",
                                              jobs={"ci": f"sleep 1.5; echo passed > {state}; sleep 30"})
            self.assertEqual(code, 0, out)
            self.assertIn(f"`cat {state}` changed after", out)
            self.assertIn("before (exit 0):\n  pending\nnow (exit 0):\n  passed", out)
            self.assertIn(f"start it again in the background: python3 {SENTINEL} change --every 0.2 --session claude:c1 -- cat {state}", out)
            self.assertFalse(list((pathlib.Path(tmp) / "sentinel" / "sessions" / "claude-c1").glob("*.pid")))

    def test_until_waits_through_pending_and_wakes_on_a_finished_result(self):
        with tempfile.TemporaryDirectory() as tmp:
            checks = pathlib.Path(tmp) / "checks.sh"
            checks.write_text(f"[ -f {tmp}/failed ] && {{ echo 'build fail'; exit 1; }}\necho 'build pending'; exit 8\n")
            code, out, *_ = self.run_sentinel(tmp, f"until --exit 0 --exit 1 --every 0.2 --session claude:c2 -- sh {checks}",
                                              jobs={"ci": f"sleep 1.5; touch {tmp}/failed; sleep 30"})
            self.assertEqual(code, 0, out)
            self.assertIn(f"`sh {checks}` exited 1 after", out)
            self.assertIn("  build fail", out)

    def test_a_wait_past_ask_after_asks_instead_of_waiting_forever(self):
        with tempfile.TemporaryDirectory() as tmp:
            code, out, *_ = self.run_sentinel(tmp, "until --every 0.2 --ask-after 1 --session claude:c3 -- false")
            self.assertEqual(code, 0, out)
            self.assertIn("`false` is still waiting after 1s", out)
            self.assertIn("Decide whether it is worth waiting longer", out)

    def test_a_command_that_cannot_run_is_named_at_once(self):
        with tempfile.TemporaryDirectory() as tmp:
            code, out, *_ = self.run_sentinel(tmp, "change --session claude:c4 -- no-such-command-here")
            self.assertEqual(code, 1, out)
            self.assertIn("cannot run `no-such-command-here`", out)

    def test_a_sentinel_is_listed_while_it_runs_and_ends_with_its_agent(self):
        with tempfile.TemporaryDirectory() as tmp:
            sentinel = f"{shlex.quote(sys.executable)} {shlex.quote(str(SENTINEL))} change --every 0.2 --label ci --session claude:c5 -- echo same"
            agent, pids, env = Harness.scenario(tmp, {"idle": "sleep 30"}, watch=[sentinel])
            self.addCleanup(Harness.end, agent, pids)
            record = pathlib.Path(tmp) / "sentinel" / "sessions" / "claude-c5" / "ci.pid"
            pid = json.loads(wait_for(record))["pid"]
            listed = subprocess.run([sys.executable, str(SENTINEL), "list", "--session", "claude:c5"], capture_output=True, text=True, env=env)
            self.assertRegex(listed.stdout, rf"^ci  pid {pid}  change: echo same$")
            os.kill(agent.pid, signal.SIGKILL)
            agent.wait()
            deadline = time.monotonic() + 10
            while proc_alive(pid) and time.monotonic() < deadline:
                time.sleep(0.05)
            self.assertFalse(proc_alive(pid))
            self.assertFalse(record.exists())


def wait_for(path, wait=60):
    deadline = time.monotonic() + wait
    while time.monotonic() < deadline:
        with contextlib.suppress(OSError):
            return path.read_text()
        time.sleep(0.05)
    raise AssertionError(f"{path} never appeared")


def proc_alive(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    return not subprocess.run(["ps", "-o", "stat=", "-p", str(pid)], capture_output=True, text=True).stdout.strip().startswith("Z")


if __name__ == "__main__":
    unittest.main()
