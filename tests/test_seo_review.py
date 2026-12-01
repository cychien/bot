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

    def test_a_report_may_quote_html_but_not_keep_a_template_placeholder(self):
        page = self.written_page()
        self.reviewed(page, "pass")
        report = page / "review.md"
        report.write_text(report.read_text() + "\nThe table element <table> and <Shot of=\"x\"> render; `<output data-url>` is empty.\n")
        self.review("record")
        report.write_text(report.read_text().replace("Verdict: pass", "Verdict: <pass or fail>", 1))
        self.assertIn("still holds the placeholder <pass or fail>", self.review("record", code=1))

    def test_a_pass_advances_the_page_and_a_later_edit_needs_a_new_review(self):
        page = self.written_page()
        self.reviewed(page, "pass")
        self.review("record")
        self.assertEqual(json.loads((page / "page.json").read_text())["stage"], "reviewed")
        self.review("passed")
        self.review("settled")
        later = time.time() + 5
        os.utime(self.site / "page.mdx", (later, later))
        self.assertEqual(self.review("passed"), "beans-guide: the latest review passed and the page has not changed since\n")
        (self.site / "page.mdx").write_text("# 咖啡豆\n\nOne more line.\n")
        self.assertIn("page.mdx changed after the last review", self.review("passed", code=1))
        self.assertIn("page.mdx changed after the last review", self.review("settled", code=1))

    def test_a_review_records_the_bytes_it_read(self):
        page = self.written_page()
        self.reviewed(page, "pass")
        self.review("record")
        recorded = json.loads((page / "page.json").read_text())["reviews"][-1]["sources"]
        self.assertEqual(recorded, {"page.mdx": "0d19db62ecb7292f6fe436a1f4dc50dedfb10a4c82d530e09bfaccde22aa6c41"})

    def test_an_edit_after_the_reviewer_started_voids_the_pass_it_records(self):
        page = self.written_page()
        self.reviewed(page, "pass")
        (self.site / "page.mdx").write_text("# 咖啡豆\n\nWritten while the reviewer read the page.\n")
        self.assertEqual(self.review("record"), "beans-guide: review passed\n")
        recorded = json.loads((page / "page.json").read_text())["reviews"][-1]["sources"]
        self.assertEqual(recorded, {"page.mdx": "0d19db62ecb7292f6fe436a1f4dc50dedfb10a4c82d530e09bfaccde22aa6c41"})
        self.assertIn("page.mdx changed after the last review", self.review("passed", code=1))

    def test_a_deleted_source_voids_the_review(self):
        page = self.written_page()
        self.reviewed(page, "pass")
        self.review("record")
        (self.site / "page.mdx").unlink()
        self.assertIn("page.mdx changed after the last review", self.review("passed", code=1))

    def test_a_review_recorded_before_hashes_still_judges_by_modification_time(self):
        page = self.written_page()
        self.reviewed(page, "pass")
        self.review("record")
        data = json.loads((page / "page.json").read_text())
        del data["reviews"][-1]["sources"]
        (page / "page.json").write_text(json.dumps(data))
        self.review("passed")
        later = time.time() + 5
        os.utime(self.site / "page.mdx", (later, later))
        self.assertIn("page.mdx changed after the last review", self.review("passed", code=1))

    def test_the_third_failing_review_ends_the_repair_loop_without_waiting_for_the_user(self):
        page = self.written_page()
        for round_ in (1, 2):
            self.reviewed(page, "fail")
            self.assertIn(f"{round_} of 2 repair rounds used", self.review("record"))
        self.reviewed(page, "fail")
        out = self.review("record")
        self.assertIn("repairing stops here", out)
        self.assertIn("do not wait for the user", out)
        self.assertTrue(json.loads((page / "page.json").read_text())["repairs_exhausted"])
        self.assertIn("stays unpublished", self.review("passed", code=1))
        self.assertIn("settled without a pass", self.review("settled"))


if __name__ == "__main__":
    unittest.main()
