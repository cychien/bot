"""image-gen: images Codex's image_gen tool writes are saved at the paths the caller asked for."""
import os
import pathlib
import subprocess
import sys
import tempfile
import textwrap
import time
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
GENERATE = ROOT / "skills" / "shared" / "image-gen" / "scripts" / "generate.py"
PNG = bytes.fromhex("89504e470d0a1a0a0000000d4948445200000001000000010806000000")


class ImageGen(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.base = pathlib.Path(self.tmp.name)
        self.codex_home = self.base / "codex-home"
        bin_dir = self.base / "bin"
        bin_dir.mkdir()
        fake = bin_dir / "codex"
        fake.write_text(textwrap.dedent(f"""\
            #!{sys.executable}
            import json, os, pathlib, sys, time
            prompt = sys.stdin.read()
            time.sleep(float(os.environ.get("FAKE_CODEX_SECONDS", "0")))
            pathlib.Path({str(self.base / "seen.txt")!r}).write_text(" ".join(sys.argv[1:]) + "\\n" + prompt)
            count = int(prompt.split("Make ")[1].split(" ")[0])
            folder = pathlib.Path(os.environ["CODEX_HOME"]) / "generated_images" / "thread-1"
            folder.mkdir(parents=True, exist_ok=True)
            for i in range(count):
                (folder / f"img-{{i}}.png").write_bytes({PNG!r} + bytes([i]))
            print(json.dumps({{"type": "thread.started", "thread_id": "thread-1"}}))
            """))
        fake.chmod(0o755)
        self.env = {**os.environ, "PATH": f"{bin_dir}{os.pathsep}{os.environ['PATH']}", "CODEX_HOME": str(self.codex_home)}

    def tearDown(self):
        self.tmp.cleanup()

    def gen(self, *args, ok=True, env=None):
        r = subprocess.run([sys.executable, str(GENERATE), *args], capture_output=True, text=True, env={**self.env, **(env or {})},
                           timeout=60)
        self.assertEqual(r.returncode == 0, ok, r.stdout + r.stderr)
        return r.stdout + r.stderr

    def test_each_variant_lands_at_its_own_path_with_the_brief_and_references_passed(self):
        ref = self.base / "series.jpg"
        ref.write_bytes(PNG)
        out = self.base / "covers" / "funnel.png"
        printed = self.gen("--out", str(out), "--prompt", "a paper funnel, no text", "--ref", str(ref), "--variants", "2")
        for name in ("funnel-v1.png", "funnel-v2.png"):
            self.assertTrue((out.parent / name).is_file(), printed)
        seen = (self.base / "seen.txt").read_text()
        self.assertIn(f"-i {ref.resolve()}", seen)
        self.assertIn("-s read-only", seen)
        self.assertIn("a paper funnel, no text", seen)
        self.assertIn("attached image 1 is a style reference", seen)

    def test_an_existing_file_is_not_overwritten_without_force(self):
        out = self.base / "cover.png"
        out.write_bytes(b"keep")
        self.assertIn("would overwrite", self.gen("--out", str(out), "--prompt", "x", ok=False))
        self.assertEqual(out.read_bytes(), b"keep")
        self.gen("--out", str(out), "--prompt", "x", "--force")
        self.assertNotEqual(out.read_bytes(), b"keep")

    def test_a_codex_run_past_its_timeout_is_stopped_with_a_clear_error(self):
        out = self.base / "slow.png"
        started = time.monotonic()
        printed = self.gen("--out", str(out), "--prompt", "x", "--timeout", "1", ok=False, env={"FAKE_CODEX_SECONDS": "30"})
        self.assertLess(time.monotonic() - started, 20)
        self.assertIn("did not finish within 1s", printed)
        self.assertFalse(out.exists())


if __name__ == "__main__":
    unittest.main()
