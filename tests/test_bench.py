"""benchmark-checklist's bench.py: two commands run alternately, every run in a TSV, and a summary that says whether the
gap clears the run-to-run variation."""
import csv
import pathlib
import shlex
import subprocess
import sys
import tempfile
import time
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
BENCH = ROOT / "skills" / "eng" / "benchmark-checklist" / "scripts" / "bench.py"
sys.path.insert(0, str(BENCH.parent))

import bench  # noqa: E402

SIDE = """\
import pathlib, sys
order = pathlib.Path(sys.argv[1])
side, values = sys.argv[2], sys.argv[3].split(",")
seen = order.read_text() if order.exists() else ""
order.write_text(seen + side)
value = values[seen.count(side)]
if value == "fail":
    sys.exit(3)
if value != "silent":
    print(f"rows written\\nelapsed_ms: {value}")
"""


class AB(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = pathlib.Path(self.tmp.name)
        (self.dir / "side.py").write_text(SIDE)
        self.order = self.dir / "order"
        self.out = self.dir / "results" / "runs.tsv"

    def tearDown(self):
        self.tmp.cleanup()

    def side(self, name, values):
        return " ".join(shlex.quote(w) for w in [sys.executable, str(self.dir / "side.py"), str(self.order), name, values])

    def bench(self, *extra, a_values="100,10,12,11", b_values="100,20,21,22", regex=r"elapsed_ms: (\d+)"):
        args = [sys.executable, str(BENCH), "ab", "--a", self.side("A", a_values), "--b", self.side("B", b_values),
                "--runs", "3", "--out", str(self.out), *extra]
        if regex:
            args += ["--metric-regex", regex]
        return subprocess.run(args, capture_output=True, text=True, timeout=60)

    def rows(self):
        with open(self.out) as f:
            return list(csv.DictReader(f, delimiter="\t"))

    def test_alternates_the_sides_after_a_warmup_round_and_records_every_run(self):
        result = self.bench()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.order.read_text(), "ABABABAB")
        rows = self.rows()
        self.assertEqual([(r["phase"], r["round"], r["side"]) for r in rows],
                         [("warmup", "1", "A"), ("warmup", "1", "B")]
                         + [("measured", str(n), s) for n in (1, 2, 3) for s in "AB"])
        self.assertEqual([float(r["metric"]) for r in rows], [100, 100, 10, 20, 12, 21, 11, 22])
        self.assertTrue(all(r["exit"] == "0" and r["error"] == "" and float(r["wall_s"]) > 0 for r in rows))
        self.assertIn("elapsed_ms: 12", pathlib.Path(rows[4]["log"]).read_text())

    def test_summary_gives_each_side_and_a_gap_outside_the_variation(self):
        lines = self.bench().stdout.splitlines()
        self.assertTrue(lines[0].startswith("preflight: load "), lines)
        self.assertRegex(lines[0], r"on \d+ cores$")
        self.assertIn(r"metric: last match of elapsed_ms: (\d+)", lines)
        self.assertIn("A  median 11  range 10-12  runs 3  failed 0", lines)
        self.assertIn("B  median 21  range 20-22  runs 3  failed 0", lines)
        self.assertIn("B - A  +10 (+90.9%)  outside the run-to-run variation (widest range 2), rank-sum p=0.1", lines)
        self.assertEqual(lines[-1], f"runs: {self.out}")

    def test_a_gap_within_the_range_is_inside_the_variation(self):
        lines = self.bench(a_values="0,10,30,20", b_values="0,22,12,40").stdout.splitlines()
        self.assertIn("B - A  +2 (+10.0%)  inside the run-to-run variation (widest range 28), rank-sum p=0.7", lines)

    def test_failed_runs_are_counted_and_left_out_of_the_statistics(self):
        result = self.bench(a_values="1,10,silent,12", b_values="1,20,fail,22")
        self.assertEqual(result.returncode, 1)
        lines = result.stdout.splitlines()
        self.assertIn("A  median 11  range 10-12  runs 2  failed 1", lines)
        self.assertIn("B  median 21  range 20-22  runs 2  failed 1", lines)
        failed = [line for line in lines if line.startswith("failed: ")]
        self.assertEqual(len(failed), 2)
        self.assertIn("A round 2: no match for the metric regex", failed[0])
        self.assertIn("B round 2: exit 3", failed[1])
        self.assertEqual([r["error"] for r in self.rows() if r["round"] == "2"], ["no match for the metric regex", "exit 3"])

    def test_a_side_with_no_successful_run_gets_no_verdict(self):
        result = self.bench(b_values="1,fail,fail,fail")
        self.assertEqual(result.returncode, 1)
        self.assertIn("B  no successful runs  failed 3", result.stdout)
        self.assertIn("B - A  none: a side has no successful runs", result.stdout)

    def test_without_a_regex_the_metric_is_wall_seconds(self):
        result = self.bench("--warmup", "0", regex=None)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("metric: wall seconds", result.stdout)
        rows = self.rows()
        self.assertEqual(len(rows), 6)
        for r in rows:
            self.assertGreater(float(r["wall_s"]), 0)
            self.assertAlmostEqual(float(r["metric"]), float(r["wall_s"]), places=5)

    def test_a_run_past_the_timeout_is_killed_and_fails(self):
        started = time.monotonic()
        result = subprocess.run([sys.executable, str(BENCH), "ab", "--a", "sleep 30", "--b", "true", "--runs", "1",
                                 "--warmup", "0", "--timeout", "0.5", "--out", str(self.out)],
                                capture_output=True, text=True, timeout=60)
        self.assertLess(time.monotonic() - started, 10)
        self.assertEqual(result.returncode, 1)
        self.assertIn("failed: A round 1: timed out", result.stdout)
        self.assertEqual(self.rows()[0]["exit"], "timeout")

    def test_each_side_runs_in_its_own_directory(self):
        for side in "ab":
            (self.dir / side).mkdir()
            (self.dir / side / "metric").write_text({"a": "5", "b": "7"}[side])
        result = subprocess.run([sys.executable, str(BENCH), "ab", "--a", "cat metric", "--b", "cat metric",
                                 "--a-dir", str(self.dir / "a"), "--b-dir", str(self.dir / "b"), "--runs", "2",
                                 "--metric-regex", r"(\d+)", "--out", str(self.out)],
                                capture_output=True, text=True, timeout=60)
        self.assertIn("A  median 5  range 5-5  runs 2  failed 0", result.stdout)
        self.assertIn("B  median 7  range 7-7  runs 2  failed 0", result.stdout)

    def test_a_regex_without_one_group_is_refused(self):
        result = self.bench(regex=r"elapsed_ms: \d+")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("exactly one capture group", result.stderr)
        self.assertFalse(self.order.exists())


class RankSum(unittest.TestCase):
    def test_exact_two_sided_p_values(self):
        self.assertAlmostEqual(bench.rank_sum_p([1, 2, 3], [4, 5, 6]), 0.1)
        self.assertAlmostEqual(bench.rank_sum_p([1, 2, 3, 4, 5], [6, 7, 8, 9, 10]), 2 / 252)
        self.assertAlmostEqual(bench.rank_sum_p([6, 7, 8, 9, 10], [1, 2, 3, 4, 5]), 2 / 252)

    def test_ties_get_midranks(self):
        self.assertEqual(bench.rank_sum_p([1, 1, 1], [1, 1, 1]), 1.0)
        self.assertAlmostEqual(bench.rank_sum_p([1, 2, 2], [2, 3, 4]), 0.3)


if __name__ == "__main__":
    unittest.main()
