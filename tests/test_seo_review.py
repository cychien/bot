import json
import os
import pathlib
import re
import sys
import time
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

from seo_fakes import SeoTestCase  # noqa: E402

UNFILLED = re.compile(r"<[^<>\n]* [^<>\n]*>")


class Review(SeoTestCase):
    def setUp(self):
        super().setUp()
        self.init()

    def test_the_prompt_is_fully_filled_and_keeps_earlier_rounds(self):
        page = self.written_page()
        prompt = self.review("prompt", "beans-guide")
        self.assertFalse(UNFILLED.findall(prompt), UNFILLED.findall(prompt))
        for expected in ("http://localhost:4321/beans-guide", str(page / "brief.md"), str(page / "review.md"), "zh-TW", "no parent"):
            self.assertIn(expected, prompt)
        self.review("prompt", "beans-guide")
        self.assertTrue((page / "review-1.md").is_file())

    def test_a_review_without_a_page_folder_gets_its_own_file(self):
        prompt = self.review("prompt", "--url", "https://coffee.example/blog/a")
        self.assertIn("none: judge against the live results page", prompt)
        self.assertTrue((self.seo / "reviews" / "coffee-example-blog-a.md").is_file())

    def test_record_rejects_an_incomplete_report(self):
        page = self.written_page()
        self.review("prompt", "beans-guide")
        out = self.review("record", code=1)
        self.assertIn("placeholder", out)
        self.assertIn("no `Verdict: pass` or `Verdict: fail` line", out)
        self.fill(page / "review.md")
        self.assertIn("all seven criteria scored 1 to 10", self.review("record", code=1))

    def test_a_pass_advances_the_page_and_a_later_edit_needs_a_new_review(self):
        page = self.written_page()
        self.reviewed(page, "pass")
        self.review("record")
        self.assertEqual(json.loads((page / "page.json").read_text())["stage"], "reviewed")
        self.review("passed")
        later = time.time() + 5
        os.utime(self.site / "page.mdx", (later, later))
        self.assertIn("changed after the last review", self.review("passed", code=1))

    def test_the_third_failing_review_stops_the_repair_loop(self):
        page = self.written_page()
        for round_ in (1, 2):
            self.reviewed(page, "fail")
            self.assertIn(f"{round_} of 2 repair rounds used", self.review("record"))
        self.reviewed(page, "fail")
        self.assertIn("two repair rounds spent; stop", self.review("record", code=1))
        self.assertIn("did not pass", self.review("passed", code=1))


if __name__ == "__main__":
    unittest.main()
