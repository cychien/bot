import pathlib
import sys
import unittest
from unittest import mock

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

from seo_fakes import SeoTestCase  # noqa: E402

BODY = "<p>" + "手沖咖啡器具的選擇會影響萃取的穩定度與風味。" * 12 + "</p>"
GOOD = f"""<html lang="zh-TW"><head><title>手沖咖啡器具推薦：新手入門清單</title>
<meta name="description" content="從濾杯、手沖壺到磨豆機，一次看懂新手需要的手沖咖啡器具。">
<link rel="canonical" href="https://coffee.example/gear">
<link rel="alternate" hreflang="en" href="https://coffee.example/en/gear">
<script type="application/ld+json">{{"@context": "https://schema.org", "@type": "Article"}}</script></head>
<body><h1>手沖咖啡器具推薦</h1>{BODY}<img src="/dripper.png" alt="陶瓷濾杯"><img src="/logo.svg" alt=""><a href="/beans">咖啡豆</a></body></html>"""
ENGLISH = """<html lang="en"><head><link rel="alternate" hreflang="zh-tw" href="https://coffee.example/gear"></head><body></body></html>"""
BROKEN = """<html><head><title>Gear</title><meta name="robots" content="noindex">
<script type="application/ld+json">{not json}</script></head><body><h1>A</h1><h1>B</h1><div id="app"><img src="/hero.png"></div></body></html>"""
LINKING = '<html><body><p>see <a href="https://coffee.example/gear">手沖咖啡器具</a></p></body></html>'
SITEMAP = b"""<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
<url><loc>https://coffee.example/gear</loc></url></urlset>"""


class TechCheck(SeoTestCase):
    def setUp(self):
        super().setUp()
        self.init()
        self.pages = {"https://coffee.example/gear": GOOD, "https://coffee.example/en/gear": ENGLISH, "https://coffee.example/broken": BROKEN}
        for patcher in (mock.patch("tech.fetch", side_effect=self.fetch),
                        mock.patch("seo_site.fetch", side_effect=lambda url, timeout=30: {
                            "https://www.coffee.example/robots.txt": b"Sitemap: https://www.coffee.example/sitemap.xml\n",
                            "https://www.coffee.example/sitemap.xml": SITEMAP}[url])):
            patcher.start()
            self.addCleanup(patcher.stop)

    def fetch(self, url, timeout=30):
        return (200, url, {}, self.pages[url]) if url in self.pages else (404, url, {}, "")

    def test_a_sound_page_passes_and_the_report_is_saved_with_its_page(self):
        self.data("inspect", "--url", "https://coffee.example/gear")
        out = self.tech("check", "https://coffee.example/gear", "--keyword", "手沖咖啡器具", "--slug", "gear")
        self.assertNotIn("FAIL", out)
        self.assertIn("PASS  images have alt text", out)
        for line in ("PASS  exactly one H1", "PASS  canonical points to itself", "PASS  hreflang en links back",
                     "PASS  structured data: Article", "PASS  in the sitemap", "PASS  Google index status: Submitted and indexed"):
            self.assertIn(line, out)
        self.assertIn("| PASS | keyword in title |", (self.seo / "pages" / "gear" / "tech.md").read_text())

    def test_common_defects_fail_with_their_evidence(self):
        out = self.tech("check", "https://coffee.example/broken", "--keyword", "手沖咖啡器具", code=1)
        for line in ("FAIL  indexable: robots: noindex", "FAIL  exactly one H1: 2 H1: A | B", "FAIL  canonical: no <link rel=canonical>",
                     "FAIL  keyword in title", "FAIL  structured data parses", "FAIL  content in the raw HTML", "FAIL  in the sitemap",
                     "missing alt: /hero.png", "not inspected; run `seo_data.py inspect --url https://coffee.example/broken`"):
            self.assertIn(line, out)

    def test_hreflang_that_is_not_returned_fails(self):
        self.pages["https://coffee.example/en/gear"] = "<html lang=en><head></head><body></body></html>"
        self.assertIn("FAIL  hreflang en links back", self.tech("check", "https://coffee.example/gear", code=1))

    def test_inbound_links_are_counted_from_the_inventory(self):
        urls = [f"https://coffee.example/p{i}" for i in range(6)]
        (self.seo / "inventory.csv").write_text("url\n" + "\n".join(["https://coffee.example/gear", *urls]) + "\n")
        for url in urls[:4]:
            self.pages[url] = LINKING
        self.assertIn("FAIL  internal links pointing here: 4 of 6", self.tech("check", "https://coffee.example/gear", "--inbound", code=1))
        self.pages[urls[4]] = LINKING
        self.assertIn("PASS  internal links pointing here: 5 of 6", self.tech("check", "https://coffee.example/gear", "--inbound"))


    def test_a_preview_that_names_the_production_address_passes_and_counts_its_own_new_pages(self):
        preview = "http://localhost:4331"
        self.pages = {f"{preview}/gear": GOOD, f"{preview}/en/gear": ENGLISH}
        hub = '<html><body><a href="/gear">gear</a></body></html>'
        urls = [f"https://coffee.example/p{i}" for i in range(4)]
        (self.seo / "inventory.csv").write_text("url\n" + "\n".join(urls) + "\n")
        for url in urls:
            self.pages[url.replace("https://coffee.example", preview)] = LINKING
        self.pages[f"{preview}/hub"] = hub
        built = b"""<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>http://localhost:4331/hub</loc></url></urlset>"""
        sitemaps = {f"{preview}/robots.txt": b"", f"{preview}/sitemap.xml": built, f"{preview}/sitemap-index.xml": b""}
        with mock.patch("seo_site.fetch", side_effect=lambda url, timeout=30: sitemaps.get(url, b"")):
            out = self.tech("check", f"{preview}/gear", "--skip-sitemap", "--inbound", "--slug", "gear")
        self.assertIn("PASS  canonical points to itself: https://coffee.example/gear for http://localhost:4331/gear (a preview", out)
        self.assertIn("PASS  hreflang en links back", out)
        self.assertIn("PASS  internal links pointing here: 5 of 5", out)

    def test_a_page_with_the_home_pages_share_image_is_warned(self):
        home = '<html><head><meta property="og:image" content="https://coffee.example/og.png"></head><body></body></html>'
        self.pages["https://coffee.example/"] = home
        self.pages["https://coffee.example/gear"] = GOOD.replace("</head>", '<meta property="og:image" content="/og.png"></head>')
        self.assertIn("WARN  share image: https://coffee.example/og.png is the home page's default", self.tech("check", "https://coffee.example/gear"))
        self.pages["https://coffee.example/gear"] = GOOD.replace("</head>", '<meta property="og:image" content="/og/gear.jpg"></head>')
        self.assertIn("PASS  share image: https://coffee.example/og/gear.jpg", self.tech("check", "https://coffee.example/gear"))

    def test_sections_added_below_the_report_survive_a_rerun(self):
        self.tech("check", "https://coffee.example/gear", "--slug", "gear")
        report = self.seo / "pages" / "gear" / "tech.md"
        report.write_text(report.read_text() + "\n## Mobile audit\n\n- CLS 0.00\n")
        self.tech("check", "https://coffee.example/gear", "--slug", "gear")
        self.assertIn("## Mobile audit\n\n- CLS 0.00", report.read_text())
        self.assertEqual(report.read_text().count("## Mobile audit"), 1)


if __name__ == "__main__":
    unittest.main()
