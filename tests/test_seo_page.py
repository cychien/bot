import json
import pathlib
import sys
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

from seo_fakes import SeoTestCase  # noqa: E402


class Publish(SeoTestCase):
    def setUp(self):
        super().setUp()
        self.init()
        self.page = self.written_page()

    def test_publishing_waits_for_a_passing_review_and_a_clean_technical_check(self):
        out = self.publish("publish", "beans-guide", "--command", "touch live.flag", code=1)
        self.assertIn("the latest review did not pass", out)
        self.assertIn("no technical check", out)
        self.reviewed(self.page, "pass")
        self.review("record")
        (self.page / "tech.md").write_text("| result | check | evidence |\n|---|---|---|\n| FAIL | exactly one H1 | 2 H1 |\n")
        self.assertIn("has failures", self.publish("publish", "beans-guide", "--command", "touch live.flag", code=1))
        self.assertFalse((self.site / "live.flag").exists())

    def test_an_approved_publish_runs_the_command_and_starts_the_follow_ups(self):
        self.reviewed(self.page, "pass")
        self.review("record")
        (self.page / "tech.md").write_text("| result | check | evidence |\n|---|---|---|\n| PASS | exactly one H1 | 1 H1 |\n")
        data = json.loads((self.page / "page.json").read_text())
        data["diff_gate"] = {"lost": ["component <Quiz>: 1 before, 0 now"]}
        (self.page / "page.json").write_text(json.dumps(data))
        self.publish("publish", "beans-guide", "--command", "touch live.flag", "--url", "https://coffee.example/beans-guide")
        (usd, service, detail), options = self.approvals[-1]
        self.assertEqual((service, options["ask"]), ("publish", True))
        self.assertIn("component <Quiz>: 1 before, 0 now", detail)
        self.assertTrue((self.site / "live.flag").exists())
        page = json.loads((self.page / "page.json").read_text())
        self.assertEqual((page["stage"], page["url"]), ("published", "https://coffee.example/beans-guide"))
        self.assertTrue(page["published"])

    def test_a_failed_publish_command_leaves_the_page_unpublished(self):
        self.reviewed(self.page, "pass")
        self.review("record")
        (self.page / "tech.md").write_text("| PASS | ok | ok |\n")
        self.assertIn("failed with exit 3", self.publish("publish", "beans-guide", "--command", "exit 3", code=1))
        self.assertEqual(json.loads((self.page / "page.json").read_text())["stage"], "reviewed")


if __name__ == "__main__":
    unittest.main()
