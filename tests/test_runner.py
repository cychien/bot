"""The suite's runner: a batch that hangs fails on its own, named, instead of holding the whole run open."""
import importlib.util
import os
import pathlib
import tempfile
import textwrap
import time
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("suite_runner", ROOT / "scripts" / "test.py")
runner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runner)


class HungBatch(unittest.TestCase):
    def test_is_killed_with_the_processes_it_started_and_names_its_tests(self):
        folder = tempfile.mkdtemp()
        pathlib.Path(folder, "hang_case.py").write_text(textwrap.dedent("""
            import os, pathlib, subprocess, sys, time, unittest

            class Hang(unittest.TestCase):
                def test_hang(self):
                    print("started", flush=True)
                    held = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
                    pathlib.Path(os.environ["HELD_PID_FILE"]).write_text(str(held.pid))
                    time.sleep(60)
        """))
        pid_file = pathlib.Path(folder, "held.pid")
        os.environ["HELD_PID_FILE"] = str(pid_file)
        self.addCleanup(os.environ.pop, "HELD_PID_FILE")
        saved = os.environ.get("PYTHONPATH")
        os.environ["PYTHONPATH"] = folder
        self.addCleanup(lambda: os.environ.__setitem__("PYTHONPATH", saved) if saved is not None else os.environ.pop("PYTHONPATH"))
        started = time.time()
        batch, code, output, _ = runner.run(["hang_case.Hang.test_hang"], timeout=2)
        self.assertLess(time.time() - started, 10)
        self.assertEqual((batch, code), (["hang_case.Hang.test_hang"], 1))
        self.assertIn("started", output.splitlines())
        self.assertEqual(output.splitlines()[-1], "Timed out after 2s, still running one of: hang_case.Hang.test_hang")
        with self.assertRaises(ProcessLookupError):
            for _ in range(50):
                os.kill(int(pid_file.read_text()), 0)
                time.sleep(0.1)


if __name__ == "__main__":
    unittest.main()
