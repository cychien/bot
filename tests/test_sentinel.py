"""The sentinel skill: background waits that cost no tokens and wake the lead exactly when it has to act."""
import contextlib
import io
import json
import os
import pathlib
import re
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


class Silence(unittest.TestCase):
    """The silence sentinel on real processes: a fake agent (a process that is not a shell) runs each job in a shell of its
    own, with its output in a file, the way an agent harness runs background jobs, then starts the sentinel the same way."""

    SESSION = "claude:w1"

    @classmethod
    def scenario(cls, tmp, jobs, watch=None, ack=(), initial=1.5):
        d = pathlib.Path(tmp)
        env = {**os.environ, "SENTINEL_HOME": str(d / "sentinel")}
        env.pop("CLAUDE_CODE_SESSION_ID", None)
        command = f"{shlex.quote(sys.executable)} {shlex.quote(str(SENTINEL))} silence --session {cls.SESSION} --interval 0.2 --initial {initial}"
        (d / "agent.py").write_text(FAKE_AGENT)
        spec = {"dir": str(d), "jobs": jobs, "watch": watch or [command]}
        agent = subprocess.Popen([sys.executable, str(d / "agent.py"), json.dumps(spec)], env=env, start_new_session=True,
                                 stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        pids = {}
        try:
            pids = json.loads(wait_for(d / "jobs.json"))
            for name in ack:
                r = subprocess.run([sys.executable, str(SENTINEL), "ack", str(pids[name]), "--session", cls.SESSION],
                                   capture_output=True, text=True, env=env)
                assert r.returncode == 0, r.stdout + r.stderr
        except BaseException:
            cls.end(agent, pids)
            raise
        (d / "go").touch()
        return agent, pids, env

    @staticmethod
    def end(agent, pids):
        for pid in [*pids.values(), agent.pid]:
            with contextlib.suppress(OSError):
                os.killpg(pid, signal.SIGKILL)
        agent.wait()

    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        jobs = {"silent": "sleep 30", "printer": "while :; do echo tick $(date +%s); sleep 0.2; done",
                "busy": f"{shlex.quote(sys.executable)} -c 'while True: pass'",
                "children": "i=0; while :; do i=$((i+1)); sleep 0.4$i; done", "idle": "sleep 31"}
        started = time.monotonic()
        agent, cls.pids, _ = cls.scenario(cls.tmp.name, jobs, ack=["idle"], initial=2.5)
        try:
            cls.exit = json.loads(wait_for(pathlib.Path(cls.tmp.name) / "exit.json"))
            cls.elapsed = time.monotonic() - started
            cls.report = (pathlib.Path(cls.tmp.name) / "watch0.out").read_text()
        finally:
            cls.end(agent, cls.pids)

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def reported(self):
        return {int(m) for m in re.findall(r"^pid (\d+) silent", self.report, re.M)}

    def test_a_silent_sleep_job_is_reported_and_the_sentinel_exits_zero(self):
        self.assertEqual(self.exit, 0, self.report)
        self.assertIn(self.pids["silent"], self.reported(), self.report)
        self.assertRegex(self.report, rf"(?m)^pid {self.pids['silent']} silent \d\.\ds \(asks after 2\.5s; no progress since the watchdog "
                                      rf"started\): sleep 30; last output: \(none\) \[.*silent\.out\]$")
        self.assertIn(f"acknowledge one meant to idle with `python3 {SENTINEL} ack <pid> --session {self.SESSION}`", self.report)
        self.assertLess(self.elapsed, 15)

    def test_a_job_that_prints_steadily_is_not_reported(self):
        self.assertNotIn(self.pids["printer"], self.reported(), self.report)

    def test_a_silent_job_that_keeps_the_cpu_busy_is_not_reported(self):
        self.assertNotIn(self.pids["busy"], self.reported(), self.report)

    def test_a_job_whose_children_change_is_not_reported(self):
        self.assertNotIn(self.pids["children"], self.reported(), self.report)

    def test_an_acknowledged_process_is_not_reported(self):
        self.assertNotIn(self.pids["idle"], self.reported(), self.report)
        self.assertEqual(self.reported(), {self.pids["silent"]}, self.report)

    def test_a_second_silence_sentinel_of_the_session_refuses_to_start(self):
        with tempfile.TemporaryDirectory() as tmp:
            first = f"{shlex.quote(sys.executable)} {shlex.quote(str(SENTINEL))} silence --session {self.SESSION} --interval 0.2 --initial 60"
            agent, pids, _ = self.scenario(tmp, {"silent": "sleep 30"}, watch=[first, first])
            try:
                self.assertEqual(json.loads(wait_for(pathlib.Path(tmp) / "exit.json")), 3)
                self.assertRegex((pathlib.Path(tmp) / "watch1.out").read_text(),
                                 r"^sentinel silence: one already watches this session \(pid \d+\); nothing to start\.\n$")
                first_dog = json.loads((pathlib.Path(tmp) / "sentinel" / "sessions" / "claude-w1" / "silence.pid").read_text())["pid"]
                self.assertTrue(proc_alive(first_dog))
            finally:
                self.end(agent, pids)

    def test_the_sentinel_exits_when_its_agent_process_exits(self):
        with tempfile.TemporaryDirectory() as tmp:
            agent, pids, _ = self.scenario(tmp, {"printer": "while :; do echo tick; sleep 0.2; done"}, initial=60)
            record = pathlib.Path(tmp) / "sentinel" / "sessions" / "claude-w1" / "silence.pid"
            try:
                dog = json.loads(wait_for(record))["pid"]
                self.assertTrue(proc_alive(dog))
                os.kill(agent.pid, signal.SIGKILL)
                agent.wait()
                deadline = time.monotonic() + 10
                while proc_alive(dog) and time.monotonic() < deadline:
                    time.sleep(0.05)
                self.assertFalse(proc_alive(dog))
                self.assertFalse(record.exists())
            finally:
                self.end(agent, pids)

    def test_the_threshold_grows_for_a_job_with_long_natural_gaps_and_never_drops_below_the_initial_value(self):
        from sentinel_lib import procs, silence
        root = procs.Process(10, 1, 0.0, 0.0, "sh -c job")

        def job_with(beats):
            job, cpu = silence.Job(root, 0.0), 0.0
            for t in range(0, 200, 5):
                cpu += 1.0 if t in beats else 0.001
                job.observe({10: root._replace(cpu=cpu)}, [10], {}, float(t), silence.CPU_FLOOR)
            return job
        steady, slow = job_with(set(range(0, 200, 10))), job_with({0, 40, 80, 120})
        self.assertEqual((steady.events, steady.longest), (19, 10.0))
        self.assertEqual(steady.threshold(30, 3, 3), 30)
        self.assertEqual((slow.events, slow.longest), (3, 40.0))
        self.assertEqual(slow.threshold(30, 3, 3), 120)
        self.assertEqual(slow.threshold(30, 3, 4), 30, "too few events yet: the initial value")
        self.assertEqual(job_with(set()).events, 0, "CPU under the floor is no progress")

    def test_with_no_agent_process_above_it_the_sentinel_says_so_and_watches_nothing(self):
        from sentinel_lib import procs, records, silence
        rows = {pid: procs.Process(pid, parent, 0.0, 0.0, command) for pid, parent, command in
                ((1, 0, "/sbin/launchd"), (5, 1, "-zsh"), (6, 5, "bash -c x"), (7, 6, "python3 sentinel.py silence"))}
        self.assertEqual(procs.find_agent(rows, me=7), (None, None))
        rows[5] = rows[5]._replace(command="node agent.js")
        self.assertEqual(procs.find_agent(rows, me=7), (rows[5], 6))
        with tempfile.TemporaryDirectory() as tmp, mock.patch.dict(os.environ, SENTINEL_HOME=tmp), \
                mock.patch.object(procs, "table", return_value={**rows, 5: rows[5]._replace(command="-zsh")}), \
                mock.patch.object(os, "getpid", return_value=7), contextlib.redirect_stdout(io.StringIO()) as out:
            self.assertEqual(silence.run("claude:w2", "t-me"), silence.NO_AGENT)
            self.assertIn("found no agent process above this one", out.getvalue())
            self.assertIn("no agent process", records.unavailable("claude:w2"))


class Identity(unittest.TestCase):
    """A sentinel with a faked process table: what it does when ps fails, and whom its record names."""

    def setUp(self):
        from sentinel_lib import procs, records, silence
        self.procs, self.records, self.silence = procs, records, silence
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.enterContext(mock.patch.dict(os.environ, SENTINEL_HOME=tmp.name))
        self.record = records.folder("claude:w3") / "silence.pid"

    def ps(self, *rows):
        """A ps run that lists rows of (pid, ppid, seconds since start, command), this process included."""
        out = "".join(f"{pid} {ppid} {age // 60:02d}:{age % 60:02d} 0:00.01 {command}\n" for pid, ppid, age, command in rows)
        return subprocess.CompletedProcess(["ps"], 0, out, "")

    def tree(self, other):
        """An agent (100) with a shell (200) running this process as the silence sentinel, beside other."""
        return self.ps((100, 1, 600, "/usr/local/bin/agent"), (200, 100, 300, "-zsh"),
                       (os.getpid(), 200, 1, "python3 sentinel.py silence --session claude:w3"), other)

    def write(self, **fields):
        self.record.parent.mkdir(parents=True, exist_ok=True)
        self.record.write_text(json.dumps({"pid": 300, "session": "claude:w3", "label": "silence", "agent": 100, "since": 0, **fields}))

    def test_a_failed_ps_is_unknown_never_no_processes(self):
        for failure in (FileNotFoundError("ps"), subprocess.CompletedProcess(["ps"], 1, "", "ps: sysctl failed")):
            with mock.patch.object(self.procs.subprocess, "run", side_effect=[failure]), self.assertRaises(self.procs.Unseen):
                self.procs.table()

    def test_a_ps_failure_during_the_claim_never_takes_over_a_live_sentinels_record(self):
        self.write(token="t-other")
        before = self.record.read_text()
        other = (300, 200, 50, "python3 sentinel.py silence --session claude:w3 --token t-other")
        with mock.patch.object(self.procs.subprocess, "run", side_effect=[self.tree(other), FileNotFoundError("ps")]), \
                contextlib.redirect_stdout(io.StringIO()) as out:
            self.assertEqual(self.silence.run("claude:w3", "t-me", interval=0), self.silence.UNSEEN)
        self.assertIn("cannot tell whether another silence sentinel of this session runs; nothing started", out.getvalue())
        self.assertEqual(self.record.read_text(), before)

    def test_a_sentinel_that_cannot_see_processes_exits_with_an_error_instead_of_staying_forever(self):
        other = (400, 1, 5, "sleep 5")
        failures = [FileNotFoundError("ps")] * self.silence.UNSEEN_SAMPLES
        with mock.patch.object(self.procs.subprocess, "run", side_effect=[self.tree(other), self.tree(other), *failures]), \
                mock.patch.object(self.silence.time, "sleep"), contextlib.redirect_stdout(io.StringIO()) as out:
            self.assertEqual(self.silence.run("claude:w3", "t-me", interval=0), self.silence.UNSEEN)
        self.assertIn(f"cannot list processes: {self.silence.UNSEEN_SAMPLES} samples in a row failed", out.getvalue())
        self.assertIn("cannot list processes", self.records.unavailable("claude:w3"))
        self.assertFalse(self.record.exists())

    def test_a_record_is_trusted_and_signaled_only_for_the_sentinel_whose_command_line_carries_its_token(self):
        now, mine = time.time(), "python3 sentinel.py silence --session claude:w3 --token t-mine"

        def table(command):
            return mock.patch.object(self.procs, "table", return_value={300: self.procs.Process(300, 200, now - 50, 0.0, command)})

        def ps(command):
            listed = subprocess.CompletedProcess(["ps"], 0, f"{command}\n", "") if command else subprocess.CompletedProcess(["ps"], 1, "", "")
            return mock.patch.object(self.procs.subprocess, "run", return_value=listed)

        def no_pidfd():
            return mock.patch.object(self.procs.os, "pidfd_open", side_effect=OSError(38, "Function not implemented"), create=True)
        cases = {"a pid reused within seconds by another session's watchdog":
                 (dict(started=now - 50, token="t-mine"), "python3 sentinel.py silence --session claude:other --token t-other"),
                 "the same pid and start with another token": (dict(started=now - 50, token="t-mine"), mine.replace("t-mine", "t-old")),
                 "a token that is only a prefix of the live one": (dict(started=now - 50, token="t-mi"), mine),
                 "a record of another session": (dict(started=now - 50, token="t-mine", session="claude:other"), mine),
                 "a record that names no token": (dict(started=now - 50), mine)}
        for case, (fields, command) in cases.items():
            self.write(**fields)
            with table(command), ps(command), no_pidfd(), mock.patch.object(self.records.os, "kill") as kill:
                self.assertIsNone(self.records.alive("claude:w3", "silence"), case)
                self.assertIsNone(self.records.stop("claude:w3", "silence"), case)
                kill.assert_not_called()
        self.write(started=now - 50, token="t-mine")
        for case, then in {"the pid changed hands between the check and the signal": "sleep 60",
                           "the sentinel ended between the check and the signal": None}.items():
            with table(mine), ps(then), no_pidfd(), mock.patch.object(self.records.os, "kill") as kill:
                self.assertIsNone(self.records.stop("claude:w3", "silence"), case)
                kill.assert_not_called()
        with table(mine), ps(mine), no_pidfd(), mock.patch.object(self.records.os, "kill") as kill:
            self.assertEqual(self.records.alive("claude:w3", "silence")["pid"], 300)
            self.assertEqual(self.records.stop("claude:w3", "silence"), 300)
            kill.assert_called_once_with(300, signal.SIGTERM)
        for failing in (mock.patch.object(self.procs, "table", side_effect=self.procs.Unseen("ps failed")),
                        mock.patch.object(self.procs.subprocess, "run", side_effect=FileNotFoundError("ps"))):
            with table(mine), failing, no_pidfd(), mock.patch.object(self.records.os, "kill") as kill, self.assertRaises(self.procs.Unseen):
                self.records.stop("claude:w3", "silence")
            kill.assert_not_called()

    def test_where_pidfds_exist_the_signal_goes_through_one_opened_before_the_command_line_is_read(self):
        calls = mock.Mock()
        calls.pidfd_open.side_effect = lambda _: os.open(os.devnull, os.O_RDONLY)
        calls.command.return_value = "python3 sentinel.py silence --token t-mine"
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

    def run_sentinel(self, tmp, args, jobs=None, initial=60):
        sentinel = f"{shlex.quote(sys.executable)} {shlex.quote(str(SENTINEL))} {args}"
        agent, pids, _ = Silence.scenario(tmp, jobs or {"idle": "sleep 30"}, watch=[sentinel], initial=initial)
        self.addCleanup(Silence.end, agent, pids)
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

    def test_a_sentinel_ends_with_its_agent(self):
        with tempfile.TemporaryDirectory() as tmp:
            sentinel = f"{shlex.quote(sys.executable)} {shlex.quote(str(SENTINEL))} change --every 0.2 --label ci --session claude:c5 -- echo same"
            agent, pids, _ = Silence.scenario(tmp, {"idle": "sleep 30"}, watch=[sentinel])
            self.addCleanup(Silence.end, agent, pids)
            record = pathlib.Path(tmp) / "sentinel" / "sessions" / "claude-c5" / "ci.pid"
            pid = json.loads(wait_for(record))["pid"]
            os.kill(agent.pid, signal.SIGKILL)
            agent.wait()
            deadline = time.monotonic() + 10
            while proc_alive(pid) and time.monotonic() < deadline:
                time.sleep(0.05)
            self.assertFalse(proc_alive(pid))
            self.assertFalse(record.exists())

    def test_the_silence_sentinel_never_asks_about_a_sentinel_that_waits_on_purpose(self):
        with tempfile.TemporaryDirectory() as tmp:
            waiting = f"{shlex.quote(sys.executable)} {shlex.quote(str(SENTINEL))} change --every 5 --session claude:c6 -- echo same"
            silence = f"{shlex.quote(sys.executable)} {shlex.quote(str(SENTINEL))} silence --session claude:c6 --interval 0.2 --initial 1.5"
            agent, pids, _ = Silence.scenario(tmp, {"ci": waiting, "silent": "sleep 30"}, watch=[silence])
            self.addCleanup(Silence.end, agent, pids)
            self.assertEqual(json.loads(wait_for(pathlib.Path(tmp) / "exit.json")), 0)
            out = (pathlib.Path(tmp) / "watch0.out").read_text()
            self.assertEqual({int(m) for m in re.findall(r"^pid (\d+) silent", out, re.M)}, {pids["silent"]}, out)
            listed = subprocess.run([sys.executable, str(SENTINEL), "list", "--session", "claude:c6"], capture_output=True, text=True,
                                    env={**os.environ, "SENTINEL_HOME": str(pathlib.Path(tmp) / "sentinel")}).stdout
            self.assertRegex(listed, r"cmd-[0-9a-f]{8}  pid \d+  change: echo same")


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
