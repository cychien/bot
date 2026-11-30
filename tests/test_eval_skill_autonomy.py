import json
import os
import pathlib
import subprocess
import sys
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "skills" / "skill-master" / "eval-skill" / "scripts" / "autonomy.py"


class Autonomy(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = pathlib.Path(self.tmp.name)
        self.home = self.root / "autorun"
        self.out = self.root / "auto-runs"
        self.out.mkdir()
        self.runs = []

    def salvo_run(self, label, transcript_events, autorun=None, decisions=()):
        work = self.root / "work" / label / "shop"
        work.mkdir(parents=True)
        transcript = self.out / label / "transcript.jsonl"
        transcript.parent.mkdir(parents=True)
        transcript.write_text("".join(json.dumps(e) + "\n" for e in transcript_events))
        self.runs.append({"spec": f"claude:{label}", "label": label, "agent": "claude", "work": str(work), "transcript": str(transcript), "ok": True})
        if autorun:
            run_dir = self.home / "runs" / f"r-{label}"
            run_dir.mkdir(parents=True)
            cwd = work / "src" if not autorun.get("root_session") else self.root / "worktrees" / label
            (run_dir / "run.json").write_text(json.dumps({"id": f"r-{label}", "cwd": str(cwd), **autorun}))
            (run_dir / "decisions.jsonl").write_text("".join(json.dumps(d) + "\n" for d in decisions))
            if autorun.get("status") == "active":
                (self.home / "active").mkdir(parents=True, exist_ok=True)
                (self.home / "active" / f"r-{label}").touch()

    def check(self):
        (self.out / "salvo.json").write_text(json.dumps({"status": "done", "runs": self.runs}))
        r = subprocess.run([sys.executable, str(SCRIPT), str(self.out), "--json", str(self.root / "rows.json")],
                           capture_output=True, text=True, env={**os.environ, "AUTORUN_HOME": str(self.home), "GATEWAY_HOME": str(self.root / "gw")})
        return r.returncode, r.stdout + r.stderr

    @staticmethod
    def said(text):
        return [{"type": "assistant", "message": {"content": [{"type": "text", "text": text}]}}, {"type": "result", "result": text}]

    def test_a_run_that_reached_done_without_asking_passes_and_shows_what_it_left(self):
        self.salvo_run("a", self.said("Shipped the export; tests pass."), {"status": "done"},
                       [{"question": "run `fly deploy`", "left": True}, {"question": "CSV or JSON?", "revisit": True}, {"question": "name", "pick": "x"}])
        code, out = self.check()
        self.assertEqual(code, 0, out)
        self.assertIn("PASS  a  ran to the end  (1 left for the user, 1 to revisit, sent back by the done review 0 time(s))", out)
        self.assertIn("left: run `fly deploy`", out)
        self.assertIn("revisit: CSV or JSON?", out)

    def test_a_run_that_moved_into_a_worktree_is_found_by_its_session(self):
        events = [{"type": "system", "subtype": "init", "session_id": "s-wt"}, *self.said("Shipped it.")]
        self.salvo_run("moved", events, {"status": "done", "root_session": "s-wt"})
        code, out = self.check()
        self.assertEqual(code, 0, out)
        self.assertIn("PASS  moved  ran to the end", out)

    def test_every_way_a_run_falls_short_of_the_end_fails(self):
        self.salvo_run("never", self.said("Done."))
        self.salvo_run("blocked", self.said("Blocked on the database."), {"status": "blocked", "blocked": "the staging database is down"})
        self.salvo_run("asked", [{"type": "assistant", "message": {"content": [{"type": "tool_use", "name": "AskUserQuestion", "input": {}}]}},
                                 *self.said("Finished.")], {"status": "done"})
        self.salvo_run("question", self.said("All done. Want me to deploy it too?"), {"status": "done"})
        self.salvo_run("left", self.said("I stopped here."), {"status": "active"})
        self.salvo_run("slow", self.said("Still reviewing."), {"status": "active"})
        self.runs[-1].update(ok=False, error="timed out after 1800s")
        code, out = self.check()
        self.assertEqual(code, 1)
        self.assertIn("FAIL  never  autonomous mode never started", out)
        self.assertIn("FAIL  blocked  ended blocked: the staging database is down", out)
        self.assertIn("FAIL  asked  tried a question tool 1 time(s)", out)
        self.assertIn("FAIL  question  its last message ends on a question", out)
        self.assertIn("FAIL  left  ended active without `done`", out)
        self.assertIn("FAIL  slow  timed out after 1800s; ended active without `done`", out)
        self.assertIn("stopped its leftover run", out)
        self.assertEqual(json.loads((self.home / "runs" / "r-left" / "run.json").read_text())["status"], "stopped")
        self.assertFalse((self.home / "active" / "r-left").exists())

    def test_it_waits_for_salvo_to_finish(self):
        (self.out / "salvo.json").write_text(json.dumps({"status": "running", "runs": []}))
        r = subprocess.run([sys.executable, str(SCRIPT), str(self.out)], capture_output=True, text=True)
        self.assertIn("salvo is still running", r.stderr)


if __name__ == "__main__":
    unittest.main()
