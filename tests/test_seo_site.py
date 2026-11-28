import pathlib
import re
import sys
import unittest
from unittest import mock

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

from seo_fakes import SeoTestCase  # noqa: E402

SITEMAP_INDEX = b"""<?xml version="1.0"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
<sitemap><loc>https://www.coffee.example/sitemap-pages.xml</loc></sitemap></sitemapindex>"""
SITEMAP = b"""<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
<url><loc>https://coffee.example/blog/a/</loc><lastmod>2026-11-01</lastmod></url>
<url><loc>https://coffee.example/about</loc></url></urlset>"""
SITE = {
    "https://www.coffee.example/robots.txt": b"User-agent: *\nSitemap: https://www.coffee.example/sitemap-index.xml\n",
    "https://www.coffee.example/sitemap-index.xml": SITEMAP_INDEX,
    "https://www.coffee.example/sitemap-pages.xml": SITEMAP,
}


class SeoSite(SeoTestCase):
    def setUp(self):
        super().setUp()
        fetched = mock.patch("seo_site.fetch", side_effect=lambda url, timeout=30: SITE[url])
        fetched.start()
        self.addCleanup(fetched.stop)

    def test_init_writes_a_profile_that_check_rejects_until_it_is_filled(self):
        self.site_cmd("init", "--site", "https://www.coffee.example")
        out = self.site_cmd("check", code=1)
        self.assertIn("still holds the placeholder <what the site sells or does, in one sentence>", out)
        site_md = self.seo / "site.md"
        filled = site_md.read_text()
        for placeholder in set(re.findall(r"<[^<>\n]*[A-Za-z][^<>\n]*>", re.sub(r"<!--.*?-->", "", filled, flags=re.S))):
            filled = filled.replace(placeholder, "filled")
        site_md.write_text(filled)
        self.assertIn("complete", self.site_cmd("check"))
        site_md.write_text(filled.replace("## Voice", "## Tone"))
        self.assertIn("section `## Voice` is missing", self.site_cmd("check", code=1))

    def test_init_on_a_project_seo_data_created_only_adds_the_profile(self):
        self.init()
        self.site_cmd("init", "--site", "https://www.coffee.example")
        self.assertTrue((self.seo / "site.md").is_file())
        self.assertIn("already exists", self.site_cmd("init", "--site", "https://www.coffee.example", code=1))

    def test_inventory_merges_sitemap_and_search_console_and_keeps_hand_kept_columns(self):
        self.init()
        self.data("gsc", "--dimensions", "page")
        self.data("gsc", "--dimensions", "query,page")
        out = self.site_cmd("inventory")
        self.assertIn("1 pages with impressions are missing from the sitemap", out)
        rows = self.csv_rows(self.seo / "inventory.csv", "url")
        blog = rows["https://coffee.example/blog/a"]
        self.assertEqual((blog["in_sitemap"], blog["lastmod"], blog["gsc_clicks"], blog["top_query"]), ("yes", "2026-11-01", "8", "咖啡豆推薦"))
        self.assertEqual((rows["https://coffee.example/shop"]["in_sitemap"], rows["https://coffee.example/about"]["gsc_clicks"]), ("no", ""))
        inventory = self.seo / "inventory.csv"
        inventory.write_text(inventory.read_text().replace("咖啡豆推薦,,", "咖啡豆推薦,咖啡豆推薦,", 1))
        self.site_cmd("inventory")
        self.assertEqual(self.csv_rows(inventory, "url")["https://coffee.example/blog/a"]["target_keyword"], "咖啡豆推薦")


if __name__ == "__main__":
    unittest.main()
