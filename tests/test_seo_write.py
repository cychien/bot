import json
import pathlib
import shutil
import subprocess
import sys
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

from seo_fakes import SeoTestCase  # noqa: E402

MODEL = """---
title: Best pour-over gear
---
import Quiz from "../components/Quiz.astro"

# Best pour-over gear

<Quiz questions={3} />

| gear | price |
|---|---|
| dripper | NT$800 |

![A ceramic dripper](/images/dripper.png)

Read [our bean guide](/beans) next.
"""


class Write(SeoTestCase):
    def setUp(self):
        super().setUp()
        self.init()

    def test_writing_waits_for_an_approved_brief(self):
        self.brief("new", "beans-guide", "--keyword", "咖啡豆")
        self.assertIn("the brief is not approved", self.write("ready", code=1))
        self.approved_page()
        self.assertIn("brief approved", self.write("ready"))

    def test_the_outline_must_be_filled(self):
        page = self.approved_page()
        self.assertIn("outline.md: missing", self.write("outline", code=1))
        shutil.copyfile(pathlib.Path(sys.modules["write"].__file__).parents[1] / "assets" / "outline-template.md", page / "outline.md")
        self.assertIn("placeholder", self.write("outline", code=1))
        self.fill(page / "outline.md")
        self.write("outline")

    def test_the_diff_gate_catches_what_a_copy_dropped_and_records_it(self):
        page = self.approved_page()
        (self.site / "model.mdx").write_text(MODEL)
        (self.site / "new.mdx").write_text(MODEL.replace("<Quiz questions={3} />\n", "").replace("/beans", "/beans-guide"))
        out = self.write("diff-gate", "beans-guide", "--old", "model.mdx", "--new", "new.mdx", code=1)
        self.assertIn("component <Quiz>: 1 before, 0 now", out)
        self.assertIn("link /beans: 1 before, 0 now", out)
        self.assertNotIn("markdown table", out)
        self.assertEqual(len(json.loads((page / "page.json").read_text())["diff_gate"]["lost"]), 2)
        self.write("diff-gate", "beans-guide", "--old", "model.mdx", "--new", "model.mdx")
        self.assertEqual(json.loads((page / "page.json").read_text())["diff_gate"]["lost"], [])

    def test_the_diff_gate_reads_a_previous_version_from_git(self):
        self.approved_page()
        (self.site / "page.mdx").write_text(MODEL)
        for command in (["git", "init", "-q"], ["git", "add", "page.mdx"],
                        ["git", "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "model"]):
            subprocess.run(command, cwd=self.site, check=True)
        (self.site / "page.mdx").write_text(MODEL.replace("![A ceramic dripper](/images/dripper.png)\n", ""))
        self.assertIn("image /images/dripper.png: 1 before, 0 now",
                      self.write("diff-gate", "beans-guide", "--old", "git:HEAD:page.mdx", "--new", "page.mdx", code=1))

    def test_claims_lists_lines_that_need_a_source(self):
        (self.site / "page.mdx").write_text("# Gear\n\nWe tested 30 drippers.\nA dripper holds coffee.\n最好的濾杯\n```\ncode 123\n```\n")
        out = self.write("claims", "page.mdx")
        self.assertIn("page.mdx:3: We tested 30 drippers.", out)
        self.assertIn("page.mdx:5: 最好的濾杯", out)
        self.assertNotIn("holds coffee", out)
        self.assertNotIn("code 123", out)

    def test_mark_records_the_written_page(self):
        page = self.approved_page()
        (self.site / "page.mdx").write_text(MODEL)
        self.write("mark", "beans-guide", "--source", "page.mdx", "--preview", "http://localhost:4321/beans-guide")
        data = json.loads((page / "page.json").read_text())
        self.assertEqual((data["stage"], data["sources"], data["preview_url"]), ("written", ["page.mdx"], "http://localhost:4321/beans-guide"))
        self.assertIn("no such source file", self.write("mark", "beans-guide", "--source", "gone.mdx", "--preview", "x", code=1))


if __name__ == "__main__":
    unittest.main()
