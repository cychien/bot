"""The why skill's anchor.py: one run gathers the code anchor from git and gh, prints it compactly, and writes the full
material to a folder, on a throwaway repository with gh replaced by a fake that serves canned replies."""
import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
ANCHOR = ROOT / "skills" / "eng" / "why" / "scripts" / "anchor.py"

FAKE_GH = f"""#!{sys.executable}
import json, os, pathlib, sys
home = pathlib.Path(os.environ["FAKE_GH"])
args = sys.argv[1:]
with open(home / "calls.log", "a") as log:
    log.write(json.dumps(args) + "\\n")
if args[:2] == ["auth", "status"]:
    sys.exit(int((home / "auth").read_text()) if (home / "auth").exists() else 0)
if args[0] == "api":
    sha = args[1].split("/")[-2]
    canned = home / "pulls" / f"{{sha}}.json"
    print(canned.read_text() if canned.exists() else "[]")
    sys.exit(0)
if args[:2] == ["pr", "view"]:
    canned = home / "prs" / f"{{args[2]}}.json"
    if canned.exists():
        print(canned.read_text())
        sys.exit(0)
    sys.exit(f"GraphQL: Could not resolve to a PullRequest with the number of {{args[2]}}.")
sys.exit(f"fake gh: unexpected {{args}}")
"""

PARSER = ["import sys", "LIMIT = 10", "def parse(text):", "    return text.split()", "def tidy(words):",
          "    return words"]

PRS = {
    11: {"number": 11, "title": "Add the parser", "author": {"login": "ada"}, "state": "MERGED",
         "mergedAt": "2026-01-02T10:00:00Z", "body": "## Why\n\nThe importer needs words, not lines.",
         "comments": [{"body": "nice"}], "reviews": [], "closingIssuesReferences": [], "labels": []},
    12: {"number": 12, "title": "Raise the batch limit", "author": {"login": "bob"}, "state": "MERGED",
         "mergedAt": "2026-01-05T10:00:00Z", "body": "Ten was too low under load, tracked in OPS-7.",
         "comments": [], "reviews": [{"state": "APPROVED"}, {"state": "COMMENTED"}],
         "closingIssuesReferences": [{"number": 45}], "labels": []},
    13: {"number": 13, "title": "Tidy before parsing", "author": {"login": "cy"}, "state": "MERGED",
         "mergedAt": "2026-01-08T10:00:00Z", "body": "Strip stray whitespace.", "comments": [], "reviews": [],
         "closingIssuesReferences": [], "labels": []},
    14: {"number": 14, "title": "Move the parser into lib", "author": {"login": "ada"}, "state": "MERGED",
         "mergedAt": "2026-01-10T10:00:00Z", "body": "", "comments": [], "reviews": [], "closingIssuesReferences": [],
         "labels": []},
}


class Anchor(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = pathlib.Path(tempfile.mkdtemp(prefix="anchor-test-"))
        cls.repo = cls.tmp / "repo"
        cls.git_only = cls.tmp / "git-only"
        cls.git_only.mkdir()
        (cls.git_only / "git").symlink_to(pathlib.Path(shutil.which("git")).resolve())
        cls.base_env = {"HOME": str(cls.tmp), "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1",
                        "GIT_AUTHOR_NAME": "Ada", "GIT_AUTHOR_EMAIL": "ada@example.com",
                        "GIT_COMMITTER_NAME": "Ada", "GIT_COMMITTER_EMAIL": "ada@example.com",
                        "TMPDIR": str(cls.tmp), "PATH": str(cls.git_only)}
        cls.repo.mkdir()
        cls.git(cls.repo, "init", "-q", "-b", "main")
        lines = list(PARSER)
        cls.c1 = cls.commit({"src/parse.py": lines}, "Add the parser (#11)\n\nFirst cut for PROJ-42, read as UTF-8.", 1)
        lines[1] = "LIMIT = 50"
        cls.c2 = cls.commit({"src/parse.py": lines}, "Raise the batch limit (#12)\n\nFixes #45 under load.", 2)
        lines[4] = "def tidy(words):  # strip"
        cls.c3 = cls.commit({"src/parse.py": lines}, "Tidy the parser", 3)
        (cls.repo / "lib").mkdir()
        cls.git(cls.repo, "mv", "src/parse.py", "lib/parse.py")
        cls.c4 = cls.commit({}, "Move the parser into lib (#14)", 4)
        cls.c5 = cls.commit({"other.txt": ["unrelated"]}, "Unrelated change", 5)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp)

    @classmethod
    def git(cls, cwd, *args, day=1):
        stamp = f"2026-01-{day:02d}T12:00:00+00:00"
        env = {**cls.base_env, "GIT_AUTHOR_DATE": stamp, "GIT_COMMITTER_DATE": stamp}
        return subprocess.run(["git", *args], cwd=cwd, env=env, check=True, capture_output=True, text=True).stdout

    @classmethod
    def commit(cls, files, message, day):
        for name, lines in files.items():
            path = cls.repo / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("\n".join(lines) + "\n")
        cls.git(cls.repo, "add", "-A")
        cls.git(cls.repo, "commit", "-q", "-m", message, day=day)
        return cls.git(cls.repo, "rev-parse", "HEAD").strip()

    def fake_gh(self, auth=0, prs=PRS, pulls=None):
        home = pathlib.Path(tempfile.mkdtemp(dir=self.tmp))
        (home / "bin").mkdir()
        (home / "bin" / "git").symlink_to(self.git_only / "git")
        gh = home / "bin" / "gh"
        gh.write_text(FAKE_GH)
        gh.chmod(0o755)
        (home / "auth").write_text(str(auth))
        (home / "prs").mkdir()
        (home / "pulls").mkdir()
        for number, pr in prs.items():
            (home / "prs" / f"{number}.json").write_text(json.dumps(pr))
        for sha, numbers in (pulls if pulls is not None else {self.c3: [13]}).items():
            (home / "pulls" / f"{sha}.json").write_text(json.dumps([{"number": n} for n in numbers]))
        return home

    def anchor(self, *args, gh_home=None, cwd=None):
        env = {**self.base_env}
        if gh_home:
            env.update(PATH=str(gh_home / "bin"), FAKE_GH=str(gh_home))
        return subprocess.run([sys.executable, str(ANCHOR), *args], cwd=cwd or self.repo, env=env, capture_output=True,
                              text=True)

    def calls(self, gh_home):
        log = gh_home / "calls.log"
        return [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []

    def test_gathers_the_anchor_through_git_and_gh(self):
        home = self.fake_gh()
        out = self.tmp / "out-full"
        run = self.anchor("lib/parse.py:2-5", "--out", str(out), gh_home=home)
        self.assertEqual(run.returncode, 0, run.stderr)
        text = run.stdout
        tie = sorted([self.c2, self.c3])
        self.assertIn(f"- lib/parse.py:2-5 - last touched by {self.c1[:7]} (2 lines), {tie[0][:7]} (1 line), "
                      f"{tie[1][:7]} (1 line)", text)
        commits = text.split("### Commits\n\n")[1].split("\n\n")[0].splitlines()[1:]
        self.assertEqual(commits, [
            f"- {self.c4[:7]} 2026-01-04 Ada, #14: Move the parser into lib (#14)",
            f"- {self.c3[:7]} 2026-01-03 Ada, #13: Tidy the parser [blame: 1 line]",
            f"- {self.c2[:7]} 2026-01-02 Ada, #12: Raise the batch limit (#12) [blame: 1 line]",
            f"- {self.c1[:7]} 2026-01-01 Ada, #11: Add the parser (#11) [blame: 2 lines]",
        ])
        self.assertNotIn(self.c5[:7], "\n".join(commits))
        self.assertIn(f'- #11 Add the parser - ada, merged 2026-01-02 - 1 comment, 0 reviews - from {self.c1[:7]}: '
                      '"The importer needs words, not lines."', text)
        self.assertIn(f"- #12 Raise the batch limit - bob, merged 2026-01-05 - 0 comments, 2 reviews - closes #45 - "
                      f'from {self.c2[:7]}: "Ten was too low under load, tracked in OPS-7."', text)
        self.assertIn(f"- #13 Tidy before parsing - cy, merged 2026-01-08 - 0 comments, 0 reviews - from {self.c3[:7]}",
                      text)
        self.assertIn(f"- #14 Move the parser into lib - ada, merged 2026-01-10 - 0 comments, 0 reviews - from "
                      f"{self.c4[:7]}\n", text)
        tickets = text.split("### Tickets\n\n")[1].split("\n")[0]
        self.assertEqual(tickets, f"#45 ({self.c2[:7]}, #12), OPS-7 (#12), PROJ-42 ({self.c1[:7]})")
        self.assertLessEqual(len(text.splitlines()), 60)

        self.assertEqual((out / "anchor.md").read_text(), text)
        blame = (out / "blame.txt").read_text()
        self.assertTrue(blame.startswith("== lib/parse.py:2-5 ==\n"))
        self.assertEqual(len([line for line in blame.splitlines() if line[:1] not in ("=", "")]), 4)
        patch = (out / "history" / "lib__parse.py.patch").read_text()
        self.assertIn(self.c1, patch)
        self.assertIn("+++ b/src/parse.py", patch)
        self.assertIn("rename to lib/parse.py", patch)
        message = (out / "commits" / f"{self.c1}.txt").read_text()
        self.assertIn("First cut for PROJ-42, read as UTF-8.", message)
        self.assertIn("PRs: #11", message)
        self.assertIn("A\tsrc/parse.py", message)
        self.assertEqual(sorted(p.name for p in (out / "commits").iterdir()),
                         sorted(f"{sha}.txt" for sha in (self.c1, self.c2, self.c3, self.c4)))
        self.assertEqual(json.loads((out / "prs" / "12.json").read_text()), PRS[12])
        self.assertEqual(sorted(p.name for p in (out / "prs").iterdir()), ["11.json", "12.json", "13.json", "14.json"])
        self.assertFalse((out / "gh-errors.txt").exists())

        lookups = [c for c in self.calls(home) if c[0] == "api"]
        self.assertEqual(lookups, [["api", f"repos/{{owner}}/{{repo}}/commits/{self.c3}/pulls"]])

    def test_without_gh_it_writes_the_git_part_and_says_the_prs_were_skipped(self):
        out = self.tmp / "out-no-gh"
        run = self.anchor("lib/parse.py:2-5", "--out", str(out))
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertIn("Skipped: gh is not installed. PR numbers in the commit messages: #11, #12, #14.", run.stdout)
        self.assertIn(f"- {self.c3[:7]} 2026-01-03 Ada, no PR: Tidy the parser [blame: 1 line]", run.stdout)
        self.assertIn("PROJ-42", run.stdout)
        self.assertFalse((out / "prs").exists())
        self.assertTrue((out / "history" / "lib__parse.py.patch").is_file())

    def test_signed_out_gh_is_skipped_after_one_status_check(self):
        home = self.fake_gh(auth=1)
        run = self.anchor("lib/parse.py:2-5", "--out", str(self.tmp / "out-signed-out"), gh_home=home)
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertIn("Skipped: gh is not signed in (gh auth status failed).", run.stdout)
        self.assertEqual(self.calls(home), [["auth", "status"]])

    def test_a_failed_pr_view_is_reported_and_the_rest_still_land(self):
        home = self.fake_gh(prs={n: pr for n, pr in PRS.items() if n != 14})
        out = self.tmp / "out-missing-pr"
        run = self.anchor("lib/parse.py:2-5", "--out", str(out), gh_home=home)
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertIn("gh failed on 1 call, first: #14: GraphQL: Could not resolve to a PullRequest with the number "
                      f"of 14. (all in {out.resolve() / 'gh-errors.txt'})", run.stdout)
        self.assertIn("- #12 Raise the batch limit", run.stdout)
        self.assertEqual(sorted(p.name for p in (out / "prs").iterdir()), ["11.json", "12.json", "13.json"])

    def test_diff_mode_blames_the_changed_lines_at_the_base(self):
        clone = self.tmp / "clone"
        self.git(self.tmp, "clone", "-q", str(self.repo), str(clone))
        parse = clone / "lib" / "parse.py"
        lines = parse.read_text().splitlines()
        lines[1] = "LIMIT = 80"
        parse.write_text("\n".join(lines + ["def extra():", "    pass"]) + "\n")
        (clone / "lib" / "fresh.py").write_text("x = 1\n")
        self.git(clone, "add", "lib/fresh.py")
        run = self.anchor("--diff", "HEAD", "--out", str(self.tmp / "out-diff"), cwd=clone)
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertIn(f"blamed at HEAD ({self.c5[:7]})", run.stdout)
        self.assertIn(f"- lib/parse.py:2 - last touched by {self.c2[:7]} (1 line)", run.stdout)
        self.assertIn("- lib/fresh.py - new in this change, no history", run.stdout)
        self.assertFalse((self.tmp / "out-diff" / "history" / "lib__fresh.py.patch").exists())

    def test_rerun_converges_and_never_clears_a_foreign_folder(self):
        out = self.tmp / "out-rerun"
        first = self.anchor("lib/parse.py:2-5", "--out", str(out))
        (out / "stale.txt").write_text("left over")
        second = self.anchor("lib/parse.py:2-5", "--out", str(out))
        self.assertEqual(first.stdout, second.stdout)
        self.assertFalse((out / "stale.txt").exists())

        foreign = self.tmp / "foreign"
        foreign.mkdir()
        (foreign / "notes.txt").write_text("mine")
        run = self.anchor("lib/parse.py:2-5", "--out", str(foreign))
        self.assertEqual(run.returncode, 1)
        self.assertIn("is not an earlier anchor folder", run.stderr)
        self.assertTrue((foreign / "notes.txt").is_file())

    def test_default_folder_is_stable_per_target(self):
        first = self.anchor("lib/parse.py:2-5")
        second = self.anchor("lib/parse.py:2-5")
        other = self.anchor("lib/parse.py:1")
        folder = [line for line in first.stdout.splitlines() if line.startswith("In ")]
        self.assertEqual(len(folder), 1)
        self.assertIn("why-anchor-", folder[0])
        self.assertIn(folder[0], second.stdout)
        self.assertNotIn(folder[0], other.stdout)

    def test_a_range_past_the_end_fails_naming_the_target(self):
        run = self.anchor("lib/parse.py:50-60", "--out", str(self.tmp / "out-bad"))
        self.assertEqual(run.returncode, 1)
        self.assertTrue(run.stderr.startswith("anchor: lib/parse.py:50-60: git blame:"), run.stderr)
        self.assertFalse((self.tmp / "out-bad").exists())


if __name__ == "__main__":
    unittest.main()
