"""secretscan: needles made where the values are carry none of them, and a scan finds each value in a file, in a base64
text, across a read's edge, and in a process's environment, arguments, and open files, and nowhere it is not."""
import base64
import contextlib
import io
import json
import os
import pathlib
import stat
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "services" / "sprites"))

import project  # noqa: E402
import secretscan  # noqa: E402
from test_sprites import ControlPlane, guest  # noqa: E402

TOKEN = b"sk-ant-oat01-CANARY-1f2e3d4c~~??>>5b6a79880a1b2c3d4e5f6071"
REFRESH = b"1//canary-refresh-9d8c7b6a5f4e3d2c1b0a"


class Needles(unittest.TestCase):
    def test_carry_no_value_and_refuse_one_too_short_to_tell_from_chance(self):
        made = secretscan.needles({"model": TOKEN})
        text = json.dumps(made)
        self.assertNotIn(TOKEN.decode(), text)
        self.assertNotIn(TOKEN.hex(), text)
        self.assertEqual([n["form"] for n in made], ["raw", "base64+0", "base64url+0", "base64+1", "base64url+1", "base64+2", "base64url+2"])
        self.assertEqual({k for n in made for k in n}, {"name", "form", "length", "at", "probe", "sha256"})
        with self.assertRaisesRegex(ValueError, "short is shorter than 24 bytes"):
            secretscan.needles({"short": b"xoxb-1234"})

    def test_one_base64_form_lies_inside_any_base64_text_that_holds_the_value(self):
        steady = set(secretscan.forms(TOKEN).values())
        for before in range(6):
            for encode in (base64.b64encode, base64.urlsafe_b64encode):
                text = encode(b"Bearer:" * before + TOKEN + b"!tail")
                self.assertTrue(any(form in text for form in steady), (before, encode.__name__))

    def test_the_cli_reads_values_from_a_file_and_the_environment_into_a_private_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            value, out = pathlib.Path(tmp, "token"), pathlib.Path(tmp, "needles.json")
            value.write_bytes(TOKEN + b"\n")
            with mock.patch.dict(os.environ, {"CANARY_REFRESH": REFRESH.decode()}), contextlib.redirect_stdout(io.StringIO()) as said:
                code = secretscan.main(["needles", f"model=file:{value}", "google=env:CANARY_REFRESH", "--out", str(out)])
            self.assertEqual((code, said.getvalue()), (0, f"11 needles for 2 values in {out}\n"))
            self.assertEqual(stat.S_IMODE(out.stat().st_mode), 0o600)
            self.assertEqual(json.loads(out.read_text()), secretscan.needles({"model": TOKEN, "google": REFRESH}))
            with contextlib.redirect_stderr(io.StringIO()) as err:
                self.assertEqual(secretscan.main(["needles", f"model={TOKEN.decode()}", "--out", str(out)]), 2)
            self.assertIn("expected NAME=file:PATH or NAME=env:VAR", err.getvalue())


class Scan(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = pathlib.Path(tmp.name).resolve()
        self.machine = self.base / "machine"
        self.machine.mkdir()
        self.needles = secretscan.needles({"model": TOKEN, "google": REFRESH})
        self.said = []

    def scan(self, roots=None, pids=None):
        return secretscan.scan(self.needles, [str(r) for r in roots or [self.machine]], pids, say=self.said.append)

    def test_finds_each_value_raw_in_base64_and_across_a_reads_edge_and_counts_a_linked_file_once(self):
        (self.machine / "config.json").write_bytes(b'{"apiKey": "' + TOKEN + b'"}')
        (self.machine / "cache").mkdir()
        (self.machine / "cache" / "blob").write_bytes(b"x" * 37 + base64.b64encode(b'{"refresh_token":"' + REFRESH + b'"}'))
        (self.machine / "big.log").write_bytes(b"." * (64 - 10) + REFRESH + b"." * 100)
        (self.machine / "near.txt").write_bytes(TOKEN[:-1] + b"X")
        (self.machine / "again").symlink_to(self.machine / "config.json")
        with mock.patch.object(secretscan, "CHUNK", 64):
            self.assertTrue(self.scan())
        self.assertEqual(sorted(self.said[:3]), [
            f"FOUND google (base64+0) in {self.machine / 'cache' / 'blob'}",
            f"FOUND google (raw) in {self.machine / 'big.log'}",
            f"FOUND model (raw) in {self.machine / 'config.json'}",
        ])
        self.assertEqual(self.said[3], "Scanned 4 files (0.0 MB) and 0 processes for 2 values.")
        self.assertEqual(len(self.said), 4)

    def test_a_clean_machine_says_so_and_names_what_it_could_not_read(self):
        (self.machine / "notes.md").write_text("nothing here")
        locked = self.machine / "locked"
        locked.write_text("?")
        locked.chmod(0)
        self.addCleanup(locked.chmod, 0o600)
        self.assertFalse(self.scan())
        self.assertEqual(self.said, ["Scanned 1 files (0.0 MB) and 0 processes for 2 values.", f"1 could not be read: {locked}",
                                     "None of them is on this machine."])

    def test_finds_a_value_in_a_process_environment_its_arguments_and_a_file_it_holds_open(self):
        held = self.base / "elsewhere" / "session.dat"
        held.parent.mkdir()
        held.write_bytes(b"--" + TOKEN + b"--")
        child = subprocess.Popen([sys.executable, "-c", "import sys, time; f = open(sys.argv[1], 'rb'); print('ready', flush=True); time.sleep(60)",
                                  str(held), "--refresh=" + REFRESH.decode()], env={**os.environ, "CANARY": TOKEN.decode()}, stdout=subprocess.PIPE)
        self.addCleanup(child.stdout.close)
        self.addCleanup(child.wait)
        self.addCleanup(child.kill)
        self.assertEqual(child.stdout.readline(), b"ready\n")
        self.assertTrue(self.scan(pids=[child.pid]))
        found = sorted(line for line in self.said if line.startswith("FOUND"))
        if sys.platform.startswith("linux"):
            self.assertEqual(found, [f"FOUND google (raw) in process {child.pid} arguments", f"FOUND model (raw) in {held}",
                                     f"FOUND model (raw) in process {child.pid} environment"])
        else:
            self.assertEqual(found, [f"FOUND google (raw) in process {child.pid} arguments and environment", f"FOUND model (raw) in {held}",
                                     f"FOUND model (raw) in process {child.pid} arguments and environment"])

    def test_runs_as_one_program_on_another_machine_with_its_needles_inside(self):
        (self.machine / "env").write_bytes(b"CLAUDE_CODE_OAUTH_TOKEN=" + TOKEN + b"\n")
        text = secretscan.program(self.needles, roots=[str(self.machine)], pids=[])
        self.assertNotIn(TOKEN.decode(), text)
        ran = subprocess.run([sys.executable, "-I", "-"], input=text, capture_output=True, text=True, cwd=self.base)
        self.assertEqual((ran.returncode, ran.stderr), (1, ""))
        self.assertEqual(ran.stdout.splitlines(), [f"FOUND model (raw) in {self.machine / 'env'}", "Scanned 1 files (0.0 MB) and 0 processes for 2 values."])


class FoundOnSprite(ControlPlane):
    def __init__(self, exit_code):
        super().__init__(existing={"bot-engineer"})
        self.exit_code = exit_code

    def guest(self, argv, stdin):
        return self.exit_code, ""


class ProjectScan(unittest.TestCase):
    def run_scan(self, exit_code):
        with tempfile.TemporaryDirectory() as tmp:
            needles = pathlib.Path(tmp, "needles.json")
            needles.write_text(json.dumps(secretscan.needles({"model": TOKEN})))
            plane, said, err = FoundOnSprite(exit_code), [], io.StringIO()
            with contextlib.redirect_stderr(err):
                code = project.main(["--org", "acme", "scan", "bot-engineer", "--needles", str(needles)], runner=plane, home=tmp,
                                    issue=None, say=said.append)
        return code, plane.calls, said, err.getvalue()

    def test_sends_the_program_with_its_needles_on_stdin_and_exits_4_when_the_sprite_holds_a_value(self):
        code, calls, said, err = self.run_scan(1)
        self.assertEqual((code, said, err), (4, ["bot-engineer: scanning for 1 values"], ""))
        [(argv, stdin)] = calls
        self.assertEqual(argv, [*guest("python3", "-I", "-")[:4], "bot-engineer--default--acme@sprites.dev", "python3 -I -"])
        self.assertEqual(repr(stdin), "<the scan with its needles>")
        self.assertTrue(stdin.text.startswith("EMBEDDED = "))
        self.assertNotIn(TOKEN.decode(), stdin.text)
        self.assertEqual(self.run_scan(0)[0], 0)
        self.assertEqual(self.run_scan(255)[::3], (1, "project scan: scanning the Sprite failed (exit 255)\n"))


if __name__ == "__main__":
    unittest.main()
