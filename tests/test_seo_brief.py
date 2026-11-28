import json
import pathlib
import sys
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

from seo_fakes import SeoTestCase  # noqa: E402


class Brief(SeoTestCase):
    def setUp(self):
        super().setUp()
        self.init()
        self.page = self.seo / "pages" / "beans-guide"

    def test_context_says_to_optimize_the_page_that_already_ranks(self):
        self.brief("new", "beans-guide", "--keyword", "咖啡豆 推薦")
        self.data("gsc", "--dimensions", "query,page")
        self.data("serp", "--keyword", "咖啡豆推薦")
        out = self.brief("context", "beans-guide")
        self.assertIn("Search Console: https://coffee.example/blog/a has 700 impressions and 8 clicks for it", out)
        self.assertIn("decision: an existing page already ranks for or targets this keyword", out)
        self.assertIn(" 1. https://a.tw/beans", out)
        self.brief("new", "beans-guide", "--keyword", "咖啡豆推薦", "--action", "optimize", "--url", "https://coffee.example/blog/a")
        self.assertEqual(json.loads((self.page / "page.json").read_text())["action"], "optimize")

    def test_context_without_data_names_what_to_fetch(self):
        self.brief("new", "beans-guide", "--keyword", "咖啡豆")
        out = self.brief("context", "beans-guide")
        self.assertIn("decision: no page ranks for or targets it; create a new page", out)
        self.assertIn("seo_data.py serp --keyword 咖啡豆", out)

    def test_approval_needs_a_complete_brief_and_goes_through_the_gate(self):
        self.brief("new", "beans-guide", "--keyword", "咖啡豆")
        self.assertIn("brief.md: line", self.brief("check", code=1))
        self.assertIn("the brief is not complete", self.brief("approve", "beans-guide", code=1))
        self.fill(self.page / "brief.md")
        self.fill(self.page / "serp.md")
        self.brief("check")
        self.brief("approve", "beans-guide")
        (usd, service, detail), options = self.approvals[-1]
        self.assertEqual((usd, service, options["ask"]), (0, "approve brief", True))
        page = json.loads((self.page / "page.json").read_text())
        self.assertEqual((page["stage"], page["history"][-1]["stage"]), ("approved", "approved"))
        self.assertIn("past its brief", self.brief("new", "beans-guide", "--keyword", "咖啡豆", code=1))


if __name__ == "__main__":
    unittest.main()
