import importlib.util
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

SCRIPT = pathlib.Path(__file__).resolve().parents[1] / "skills" / "shared" / "leftovers" / "scripts" / "leftovers.py"
spec = importlib.util.spec_from_file_location("leftovers", SCRIPT)
leftovers = importlib.util.module_from_spec(spec)
spec.loader.exec_module(leftovers)


def alive(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    return not subprocess.run(["ps", "-o", "stat=", "-p", str(pid)], capture_output=True, text=True).stdout.strip().startswith("Z")


class Command(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = pathlib.Path(self.tmp.name).resolve() / "work"
        self.root.mkdir()
        self.addCleanup(self.tmp.cleanup)

    def spawn(self):
        p = subprocess.Popen(["sleep", "300"], cwd=self.root, start_new_session=True)
        self.addCleanup(lambda: (p.poll() is None and p.kill(), p.wait()))
        time.sleep(0.2)
        return p

    def run_cli(self, *args):
        return subprocess.run([sys.executable, "-I", str(SCRIPT), "--root", str(self.root), "--session", f"claude:{self.id()}", *args],
                              cwd=self.root.parent, capture_output=True, text=True)

    def test_it_lists_what_still_runs_and_kills_it_on_request(self):
        p = self.spawn()
        listed = self.run_cli()
        self.assertEqual(listed.returncode, 1, listed.stdout + listed.stderr)
        self.assertRegex(listed.stdout, rf"\bpid {p.pid}\b")
        self.assertIn("1 still running. Stop them with: python3 ", listed.stdout)
        self.assertIn("leftovers.py --kill", listed.stdout)
        killed = self.run_cli("--kill")
        self.assertEqual(killed.returncode, 0, killed.stdout + killed.stderr)
        self.assertTrue(killed.stdout.startswith("leftovers: killed 1, none remain"), killed.stdout)
        p.wait(timeout=5)
        self.assertFalse(alive(p.pid))

    def test_nothing_left_exits_0(self):
        done = self.run_cli()
        self.assertEqual((done.returncode, done.stdout.splitlines()[0]), (0, "leftovers: none remain"))


class Sweep(unittest.TestCase):
    def test_high_load_with_nothing_left_names_the_top_cpu_processes(self):
        table = [
            {"pid": 900, "ppid": 1, "pgid": 900, "stat": "R", "elapsed": "3-02:00:00", "cpu": 310.0, "command": "node drizzle-kit studio"},
            {"pid": 901, "ppid": 4242, "pgid": 901, "stat": "R", "elapsed": "00:10", "cpu": 90.0, "command": "vitest run"},
            {"pid": 902, "ppid": 1, "pgid": 902, "stat": "S", "elapsed": "01:00", "cpu": 0.0, "command": "idle"},
            {"pid": 903, "ppid": 1, "pgid": 903, "stat": "R", "elapsed": "9-00:00:00", "cpu": 50.0, "command": "WindowServer"},
        ]
        cwds = {900: "/work/app", 901: "/work/app"}
        with mock.patch.object(leftovers, "process_table", return_value=table), mock.patch.object(leftovers, "process_cwds", return_value=cwds), \
                mock.patch.object(leftovers.os, "getloadavg", return_value=(50.0, 40.0, 30.0)), mock.patch.object(leftovers.os, "cpu_count", return_value=8), \
                mock.patch.object(leftovers, "launchd_jobs", return_value={903}):
            found, out = leftovers.sweep(["/elsewhere"], orphan_roots=[])
        self.assertEqual(found, [])
        self.assertIn("load 50.0 exceeds 8 cores", out)
        first, second = [line for line in out.splitlines() if "drizzle-kit" in line or "vitest" in line]
        self.assertIn("900", first)
        self.assertIn("likely leftover", first)
        self.assertIn("/work/app", first)
        self.assertNotIn("likely leftover", second)
        self.assertNotIn("likely leftover", next(line for line in out.splitlines() if "WindowServer" in line))
        self.assertNotIn("idle", out)

    def test_an_orphan_in_a_worktree_counts_but_a_launchd_job_there_does_not(self):
        table = [
            {"pid": 700, "ppid": 1, "pgid": 700, "stat": "S", "elapsed": "21:13:33", "cpu": 0.0, "command": "python3 /repo/land.py runner run"},
            {"pid": 701, "ppid": 1, "pgid": 701, "stat": "S", "elapsed": "05:00", "cpu": 0.0, "command": "node /repo/server.js"},
        ]
        with mock.patch.object(leftovers, "process_table", return_value=table), mock.patch.object(leftovers, "process_cwds", return_value={}), \
                mock.patch.object(leftovers, "launchd_jobs", return_value={700}), mock.patch.object(leftovers.os, "getloadavg", return_value=(0.5,) * 3):
            found, _ = leftovers.sweep([], orphan_roots=["/repo"])
        self.assertEqual([p["pid"] for p in found], [701])

    def test_launchd_jobs_are_the_pids_launchctl_lists(self):
        listing = "PID\tStatus\tLabel\n54788\t-15\tcom.skills.land-runner\n-\t0\tcom.apple.idle\n412\t0\tcom.apple.Finder\n"
        done = subprocess.CompletedProcess(["launchctl", "list"], 0, stdout=listing, stderr="")
        with mock.patch.object(leftovers.subprocess, "run", return_value=done):
            self.assertEqual(leftovers.launchd_jobs(), {54788, 412})
        with mock.patch.object(leftovers.subprocess, "run", side_effect=FileNotFoundError("launchctl")):
            self.assertEqual(leftovers.launchd_jobs(), set())

    def test_normal_load_prints_no_cpu_report(self):
        with mock.patch.object(leftovers.os, "getloadavg", return_value=(0.5, 0.5, 0.5)):
            _, out = leftovers.sweep(["/nonexistent-leftovers-root"], orphan_roots=[])
        self.assertNotIn("exceeds", out)

    def test_a_scan_that_cannot_run_raises_cannot_scan_with_code_2(self):
        with mock.patch.object(leftovers.subprocess, "run", side_effect=FileNotFoundError("ps")):
            with self.assertRaises(leftovers.CannotScan):
                leftovers.process_table()
        self.assertEqual(leftovers.CannotScan.code, 2)


class ProcCwds(unittest.TestCase):
    def test_reads_only_numbered_process_entries_from_proc(self):
        with tempfile.TemporaryDirectory() as tmp:
            proc = pathlib.Path(tmp)
            for name, cwd in (("41", "/srv/app"), ("42", "/srv/gone (deleted)")):
                (proc / name).mkdir()
                (proc / name / "cwd").symlink_to(cwd)
            (proc / "self").symlink_to(proc / "41")
            (proc / "thread-self").mkdir()
            (proc / "sys").mkdir()
            self.assertEqual(leftovers.process_cwds(proc), {41: "/srv/app", 42: "/srv/gone"})


class LeadProcesses(unittest.TestCase):
    def row(self, pid, ppid, command):
        return {"pid": pid, "ppid": ppid, "pgid": pid, "stat": "S", "elapsed": "00:10", "cpu": 0.0, "command": command}

    def test_a_marked_environment_or_command_line_marks_the_process_and_every_descendant(self):
        with tempfile.TemporaryDirectory() as tmp:
            proc = pathlib.Path(tmp)
            for pid, environ in ((10, b"HOME=/h\0VERIFY_LEAD=1\0"), (20, b"VERIFY_LEAD=10\0"), (40, b"PATH=/bin\0")):
                (proc / str(pid)).mkdir()
                (proc / str(pid) / "environ").write_bytes(environ)
            table = [self.row(10, 1, "node watch.js"), self.row(11, 10, "sh -c tail"), self.row(12, 11, "tail -f log"),
                     self.row(20, 1, "sleep 9"), self.row(30, 1, "sh -c 'VERIFY_LEAD=1 tail -f log'"), self.row(31, 30, "tail -f log"),
                     self.row(40, 1, "echo XVERIFY_LEAD=1 VERIFY_LEAD=12"), self.row(50, 40, "sleep 1")]
            from_lead = leftovers.lead_test(table, proc)
            self.assertEqual({row["pid"] for row in table if from_lead(row["pid"])}, {10, 11, 12, 30, 31})


class SalvoOwnership(unittest.TestCase):
    def test_only_this_sessions_salvo_runs_and_ones_with_no_owner_count(self):
        with tempfile.TemporaryDirectory() as tmp:
            for name, owner in (("mine", "claude:s-1"), ("theirs", "claude:s-2"), ("legacy", None), ("unwritten", ...)):
                folder = pathlib.Path(tmp) / f"salvo-{name}"
                folder.mkdir()
                if owner is not ...:
                    (folder / "salvo.json").write_text(json.dumps({"status": "running", "owner": owner}))
            with mock.patch.object(leftovers, "SALVO_GLOBS", (f"{tmp}/salvo-*",)):
                names = lambda session: sorted(pathlib.Path(p).name for p in leftovers.salvo_dirs(session))  # noqa: E731
                self.assertEqual(names("claude:s-1"), ["salvo-legacy", "salvo-mine", "salvo-unwritten"])
                self.assertEqual(names(None), ["salvo-legacy", "salvo-mine", "salvo-theirs", "salvo-unwritten"])
            with mock.patch.dict(os.environ, {"CLAUDE_CODE_SESSION_ID": "s-9"}, clear=False):
                self.assertEqual(leftovers.this_session(None), "claude:s-9")
                self.assertEqual(leftovers.this_session("codex:t-1"), "codex:t-1")


if __name__ == "__main__":
    unittest.main()
