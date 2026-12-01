import datetime as dt
import json
import os
import pathlib
import subprocess
import sys
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

from seo_fakes import MONITOR_SCRIPTS, SeoTestCase, monitor  # noqa: E402
from seodata.http import ApiError  # noqa: E402

PAGES = {
    "now": [("https://coffee.example/a", 20, 1000, 0.02, 9.5), ("https://coffee.example/b", 30, 2000, 0.015, 4.0),
            ("https://coffee.example/c", 5, 300, 0.016, 6.0), ("https://coffee.example/new", 1, 120, 0.008, 12.0)],
    "before": [("https://coffee.example/a", 50, 1100, 0.045, 5.1), ("https://coffee.example/b", 60, 2000, 0.03, 4.2),
               ("https://coffee.example/c", 5, 100, 0.05, 6.0)],
}
QUERIES = {"now": [("咖啡豆推薦", 10, 400, 0.025, 8.0), ("手沖咖啡", 3, 900, 0.003, 14.0)],
           "before": [("咖啡豆推薦", 2, 200, 0.01, 15.0), ("手沖咖啡", 3, 900, 0.003, 13.0)]}


class Monitor(SeoTestCase):
    def setUp(self):
        super().setUp()
        self.init()
        self.current, self.previous = monitor.windows(28)
        self.apis.gsc_rows = self.rows

    def rows(self, body):
        label = "now" if body["startDate"] == self.current[0].isoformat() else "before"
        data = PAGES if body["dimensions"] == ["page"] else QUERIES
        return [{"keys": [k], "clicks": c, "impressions": i, "ctr": ctr, "position": p} for k, c, i, ctr, p in data[label]]

    def gsc_bodies(self):
        return [c[3] for c in self.apis.calls if "searchAnalytics/query" in c[1]]

    def test_one_report_fetches_the_four_windows_once_and_reuses_them(self):
        self.assertIn("fetched 4 of 4 Search Console records", self.monitor("report"))
        windows = {(b["dimensions"][0], b["startDate"], b["endDate"]) for b in self.gsc_bodies()}
        self.assertEqual(windows, {(d, w[0].isoformat(), w[1].isoformat()) for d in ("page", "query") for w in (self.current, self.previous)})
        self.assertEqual(len(self.records()), 4)
        self.assertIn("fetched 0 of 4 Search Console records", self.monitor("report"))
        self.assertEqual(len(self.gsc_bodies()), 4)

    def test_a_failed_fetch_writes_no_half_report(self):
        def failing(body):
            if body["startDate"] == self.previous[0].isoformat():
                raise ApiError("POST searchAnalytics -> HTTP 503: backend error")
            return self.rows(body)
        self.apis.gsc_rows = failing
        out = self.monitor("report", code=1)
        self.assertIn(f"could not fetch Search Console page rows for {self.previous[0]}..{self.previous[1]}", out)
        self.assertFalse((self.seo / "monitor").exists())

    def test_the_report_tells_a_lost_ranking_from_a_lost_click_through(self):
        self.monitor("report")
        report = (self.seo / "monitor" / f"{dt.date.today()}.md").read_text()
        self.assertIn("| https://coffee.example/a | 50 | 20 | 5.1 | 9.5 | 4.5 | 2.0 | ranking dropped: improve the page |", report)
        self.assertIn("| https://coffee.example/b | 60 | 30 | 4.2 | 4.0 | 3.0 | 1.5 | CTR dropped at the same rank", report)
        self.assertIn("| https://coffee.example/new | 0 | 120 | 12.0 |", report)
        self.assertIn("| 咖啡豆推薦 | 15.0 | 8.0 | 400 |", report)
        self.assertNotIn("| 手沖咖啡 |", report)

    def test_recent_edits_wait_and_due_follow_ups_are_recorded_once(self):
        today = dt.date.today()
        (self.seo / "inventory.csv").write_text(f"url,last_edited\nhttps://coffee.example/a,{today - dt.timedelta(days=10)}\n"
                                                f"https://coffee.example/b,{today - dt.timedelta(days=90)}\n")
        page = self.seo / "pages" / "new" / "page.json"
        page.parent.mkdir(parents=True)
        page.write_text(json.dumps({"url": "https://coffee.example/new", "published": str(today - dt.timedelta(days=15))}))
        out = self.monitor("report")
        self.assertIn("1 recently edited, 1 follow-ups recorded", out)
        checks = json.loads(page.read_text())["checks"]
        self.assertEqual((list(checks), checks["day14"]["impressions"]), (["day14"], 120))
        self.assertIn("0 follow-ups recorded", self.monitor("report"))

    def test_a_published_page_without_a_live_url_is_named_instead_of_failing_the_report(self):
        today = dt.date.today()
        page = self.seo / "pages" / "lost-url" / "page.json"
        page.parent.mkdir(parents=True)
        page.write_text(json.dumps({"url": None, "published": str(today - dt.timedelta(days=15))}))
        out = self.monitor("report")
        self.assertIn("0 follow-ups recorded", out)
        report = (self.seo / "monitor" / f"{today}.md").read_text()
        self.assertIn("## Published pages with no live URL\n\n- lost-url: run the seo-page skill's "
                      "`publish.py landed lost-url --url <live url>`, or set `url` in its page.json\n", report)
        self.assertNotIn("checks", json.loads(page.read_text()))



class Entrypoint(unittest.TestCase):
    def test_the_spend_gate_prices_the_report_free_before_any_fetch(self):
        script = MONITOR_SCRIPTS / "monitor.py"
        self.assertIn("# guard: spend-gate", script.read_text()[:4096])
        r = subprocess.run([sys.executable, str(script), "report"], capture_output=True, text=True, cwd="/",
                           env={**os.environ, "GUARD_SPEND_ESTIMATE": "1"})
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(json.loads(r.stdout.strip())["usd"], 0)


if __name__ == "__main__":
    unittest.main()
