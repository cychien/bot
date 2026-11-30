import csv
import http.server
import io
import json
import os
import pathlib
import subprocess
import sys
import threading
import unittest
from unittest import mock

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

from seo_fakes import BRIEF_SCRIPTS, SERPS, SeoTestCase  # noqa: E402

import serp_pages  # noqa: E402

FILLER = "新手挑選咖啡豆時，先看烘焙日期與產地，再依照沖煮方式決定研磨粗細。" * 12
GUIDE = f"""<!doctype html><html lang="zh-TW"><head><meta charset="utf-8"><title>咖啡豆怎麼挑？2026 完整指南</title>
<meta name="description" content="從產地、烘焙度到保存，一次看懂。">
<script type="application/ld+json">{{"@context": "https://schema.org", "@graph": [
 {{"@type": "Article", "datePublished": "2026-09-01T08:00:00+08:00", "dateModified": "2026-10-15T08:00:00+08:00"}},
 {{"@type": "FAQPage", "mainEntity": []}}]}}</script></head>
<body><header><nav><img src="/logo.png" alt="logo"><a href="/">首頁</a></nav></header>
<article><header><h1>咖啡豆怎麼<em>挑</em></h1></header>
<p>{FILLER}</p><h2>1. 如何挑選咖啡豆</h2><p>看<b>烘焙</b>日期。</p><img src="/a.jpg"><img src="/b.jpg">
<h3>淺焙還是深焙</h3><p>依口味。</p><table><tr><td>淺焙</td><td>果酸</td></tr></table>
<h2>保存方法</h2><p>密封避光。</p><iframe src="https://www.youtube.com/embed/x"></iframe>
<h2>常見問題</h2><details><summary>咖啡豆可以冷凍嗎？</summary><p>可以，分裝後冷凍。</p></details>
<svg><title>icon</title></svg></article>
<footer><h2>訂閱電子報</h2><img src="/footer.png"></footer><script>window.x = 1</script></body></html>"""
LISTING = f"""<html><head><meta charset="big5"><meta property="article:published_time" content="2025-12-01">
<title>十大咖啡豆推薦</title></head><body><main><h1>十大咖啡豆推薦</h1><p>{FILLER}</p>
<h2>如何挑選咖啡豆？</h2><p>產地。</p><h2>常見問題</h2><p>問答。</p></main></body></html>"""
COMPARE = f"""<html><head><title>咖啡豆比較</title></head><body><div class="content"><h1>咖啡豆比較</h1><p>{FILLER}</p>
<h2>二、如何挑選咖啡豆</h2><p>比較表。</p><h2>常見問題！</h2><p>問答。</p></div><aside><h2>熱門文章</h2></aside></body></html>"""
MOVED = f"<html><head><title>保存</title></head><body><article><h1>咖啡豆保存</h1><p>{FILLER}</p><h2>保存方法</h2></article></body></html>"
APP = "<html><head><title>App</title></head><body><div id=root></div><script src=/app.js></script></body></html>"
CHALLENGE = ("<html><head><title>Just a moment...</title></head><body><div id=cf-chl-widget>Checking your browser</div>"
             "<script src=/cdn-cgi/challenge-platform/x.js></script></body></html>")
PAGES = {
    "/guide": (200, "text/html; charset=utf-8", GUIDE.encode()),
    "/listing": (200, "text/html", LISTING.encode("big5")),
    "/compare": (200, "text/html; charset=utf-8", COMPARE.encode()),
    "/moved": (200, "text/html; charset=utf-8", MOVED.encode()),
    "/forbidden": (403, "text/html", b"<html><body>Forbidden</body></html>"),
    "/app": (200, "text/html", APP.encode()),
    "/challenge": (200, "text/html", CHALLENGE.encode()),
    "/report.pdf": (200, "application/pdf", b"%PDF-1.7"),
    "/gone": (404, "text/html", b"<html><body>Not found</body></html>"),
}
ORDER = ["/guide", "/listing", "/compare", "/old", "/forbidden", "/app", "/challenge", "/slow", "/report.pdf", "/gone"]


class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        path = self.path.split("?")[0].rstrip("/")
        try:
            if path == "/old":
                self.send_response(301)
                self.send_header("Location", "/moved")
                self.end_headers()
                return
            if path == "/slow":
                threading.Event().wait(3)
            status, content_type, body = PAGES.get(path, (200, "text/html", b"<html>slow</html>"))
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def log_message(self, *_):
        pass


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

    def test_a_complete_brief_becomes_final_without_waiting_for_the_user(self):
        self.brief("new", "beans-guide", "--keyword", "咖啡豆")
        self.assertIn("brief.md: line", self.brief("check", code=1))
        self.assertIn("the brief is not complete", self.brief("approve", "beans-guide", code=1))
        self.fill(self.page / "brief.md")
        self.fill(self.page / "serp.md")
        self.brief("check")
        self.assertIn("final; the writer may start", self.brief("approve", "beans-guide"))
        self.assertFalse(any(options.get("ask") for _, options in self.approvals))
        page = json.loads((self.page / "page.json").read_text())
        self.assertEqual((page["stage"], page["history"][-1]["stage"]), ("approved", "approved"))
        self.assertIn("past its brief", self.brief("new", "beans-guide", "--keyword", "咖啡豆", code=1))


class SerpPages(SeoTestCase):
    """brief.py serp-pages against a local server: the SERP comes through seo_data.py and the fake DataForSEO."""

    def setUp(self):
        super().setUp()
        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=self.server.serve_forever, args=(0.05,), daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        base = f"http://127.0.0.1:{self.server.server_port}"
        for patch in (mock.patch.dict(SERPS, {"咖啡豆": [base + path for path in ORDER]}),
                      mock.patch.dict(os.environ, {"NO_PROXY": "127.0.0.1"}), mock.patch.object(serp_pages, "TIMEOUT_SECONDS", 0.5)):
            patch.start()
            self.addCleanup(patch.stop)
        self.init()
        self.brief("new", "beans-guide", "--keyword", "咖啡豆")
        self.serp = self.seo / "pages" / "beans-guide" / "serp"

    def structure(self):
        return {int(r["rank"]): r for r in csv.DictReader(io.StringIO((self.serp / "structure.csv").read_text()))}

    def test_it_needs_the_saved_serp(self):
        self.assertIn("seo_data.py serp --keyword 咖啡豆", self.brief("serp-pages", "beans-guide", code=1))

    def test_every_result_is_read_or_named_with_the_reason_it_was_not(self):
        self.data("serp", "--keyword", "咖啡豆")
        out = self.brief("serp-pages", "beans-guide")
        self.assertIn("read 4 of 10 top results for 咖啡豆", out)
        rows = self.structure()
        self.assertEqual({rank: (r["status"], r["detail"]) for rank, r in rows.items() if r["status"] != "ok"}, {
            5: ("blocked", "HTTP 403"),
            6: ("script-only", "0 words in the HTML; the rest needs JavaScript"),
            7: ("blocked", "a bot check answered instead of the page"),
            8: ("failed", "timed out after 0.5s"),
            9: ("failed", "not a web page (application/pdf)"),
            10: ("failed", "HTTP 404"),
        })
        unread = out.split("open these in a browser instead:")[1]
        for rank in (5, 6, 7, 8, 9, 10):
            self.assertIn(f"\n{rank:>2}  ", unread)
        self.assertEqual(sorted(p.name for p in self.serp.iterdir()), ["01.md", "02.md", "03.md", "04.md", "structure.csv"])

    def test_the_structure_comes_from_the_article_not_the_page_chrome(self):
        self.data("serp", "--keyword", "咖啡豆")
        self.brief("serp-pages", "beans-guide")
        guide = self.structure()[1]
        self.assertEqual((guide["title"], guide["h1"]), ("咖啡豆怎麼挑？2026 完整指南", "咖啡豆怎麼挑"))
        self.assertEqual(guide["h2s"], "1. 如何挑選咖啡豆 | 保存方法 | 常見問題")
        self.assertEqual((guide["schema_types"], guide["published"], guide["modified"]), ("Article;FAQPage", "2026-09-01", "2026-10-15"))
        self.assertEqual((guide["images"], guide["tables"], guide["videos"]), ("2", "1", "1"))
        self.assertGreater(int(guide["words"]), 300)
        self.assertEqual((self.structure()[2]["h2s"], self.structure()[2]["published"]), ("如何挑選咖啡豆？ | 常見問題", "2025-12-01"),
                         "a Big5 page decodes by its meta charset")
        self.assertEqual(self.structure()[3]["h2s"], "二、如何挑選咖啡豆 | 常見問題！", "the aside's heading stays out")
        self.assertTrue(self.structure()[4]["final_url"].endswith("/moved"))
        page = (self.serp / "01.md").read_text()
        self.assertIn("# 咖啡豆怎麼挑\n", page)
        self.assertIn("## 1. 如何挑選咖啡豆\n\n看烘焙日期。\n\n### 淺焙還是深焙", page)
        self.assertNotIn("訂閱電子報", page)
        self.assertIn("\n淺焙 | 果酸\n", page)

    def test_it_prints_the_headings_three_results_share_and_reruns_clean(self):
        self.data("serp", "--keyword", "咖啡豆")
        out = self.brief("serp-pages", "beans-guide")
        self.assertIn("H2s shared by 3+ results: 1. 如何挑選咖啡豆 (results 1, 2, 3); 常見問題 (results 1, 2, 3)", out)
        self.assertNotIn("保存方法 (results", out)
        (self.serp / "stale.md").write_text("from an earlier run")
        self.brief("serp-pages", "beans-guide", "--top", "3")
        self.assertEqual(sorted(p.name for p in self.serp.iterdir()), ["01.md", "02.md", "03.md", "structure.csv"])

    def test_a_results_list_read_by_hand_stands_in_for_the_paid_serp(self):
        urls = self.seo / "pages" / "beans-guide" / "serp-urls.txt"
        urls.write_text("# google.com.tw, zh-TW, 2026-11-30\n\n" + "\n".join(SERPS["咖啡豆"][:3] + [SERPS["咖啡豆"][0]]) + "\n")
        out = self.brief("serp-pages", "beans-guide", "--urls-file", str(urls))
        self.assertIn("read 3 of 3 top results for 咖啡豆", out)
        self.assertEqual(sorted(self.structure()), [1, 2, 3])
        self.assertEqual(self.structure()[1]["h2s"], "1. 如何挑選咖啡豆 | 保存方法 | 常見問題")
        self.assertFalse(list(self.seo.glob("raw/*serp*")), "the hand-read list buys nothing")
        self.assertIn("read by hand", (self.seo / "pages" / "beans-guide" / "log.md").read_text())
        urls.write_text("1. https://a.tw/beans\n")
        self.assertIn("not URLs", self.brief("serp-pages", "beans-guide", "--urls-file", str(urls), code=1))

    def test_a_result_google_only_gave_as_a_redirect_is_named_not_fetched(self):
        serp = {"items": [{"type": "organic", "rank_group": 1, "url": "https://google.com/goto?url=x"},
                          {"type": "organic", "rank_group": 2, "url": "https://a.tw/x/?srsltid=1"},
                          {"type": "organic", "rank_group": 2, "url": "https://a.tw/x"},
                          {"type": "organic", "rank_group": 11, "url": "https://b.tw/"}]}
        results = serp_pages.organic_results(serp, 10)
        self.assertEqual([(r.rank, r.status) for r in results], [(1, "unresolved"), (2, "ok")])


class Entrypoint(unittest.TestCase):
    def test_the_spend_gate_prices_serp_pages_free_before_any_fetch(self):
        r = subprocess.run([sys.executable, str(BRIEF_SCRIPTS / "brief.py"), "serp-pages", "beans-guide"], capture_output=True,
                           text=True, cwd="/", env={**os.environ, "GUARD_SPEND_ESTIMATE": "1"})
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(json.loads(r.stdout.strip())["usd"], 0)


if __name__ == "__main__":
    unittest.main()
