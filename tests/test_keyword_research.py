import pathlib
import sys
import json
import tempfile
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

from seo_fakes import BEANS_MONTHLY, SeoTestCase, dfs  # noqa: E402
from seodata import records  # noqa: E402
from seodata.project import Project  # noqa: E402


class KeywordResearch(SeoTestCase):
    def research(self):
        self.init()
        self.kwr("start", "--mode", "open", "--seed", "咖啡豆")
        self.data("labs-ideas", "--seed", "咖啡豆")
        self.data("labs-competitors", "--seed", "咖啡豆")
        self.data("gsc", "--dimensions", "query")
        self.data("gsc", "--dimensions", "query,page")
        self.data("autocomplete", "--seed", "咖啡豆")
        (self.seo / "keywords" / "judgments.csv").write_text(
            "keyword,relevance,business_value,note,pattern\n咖啡豆,3,3,,beans [modifier]\n咖啡豆推薦,3,2,,beans [modifier]\n"
            "手沖咖啡,2,1,,\n咖啡機,0,,out of scope,beans [modifier]\n咖啡豆 評價,2,2,,\n")
        self.kwr("kept")
        self.data("ads-metrics", "--keywords-file", ".seo/keywords/kept.txt")
        self.data("dfs-volume", "--keywords-file", ".seo/keywords/kept.txt")
        self.data("labs-difficulty", "--keyword", "咖啡豆推薦")
        self.data("serp", "--keywords-file", ".seo/keywords/kept.txt")
        self.data("labs-page-keywords", "--keyword", "咖啡豆")
        self.kwr("build")

    def rows(self, name="keywords.csv", key="keyword"):
        return self.csv_rows(self.seo / "keywords" / name, key)

    def test_volume_of_record_is_google_ads_and_the_cross_check_is_kept(self):
        self.research()
        beans = self.rows()["咖啡豆"]
        self.assertEqual((beans["volume"], beans["volume_source"], beans["dfs_ads_volume"]), ("5400", "google_ads_api", "4400"))
        self.assertEqual(beans["volume_gap_pct"], "19")
        self.assertEqual((beans["ads_bid_low"], beans["ads_bid_high"], beans["ads_currency"]), ("8.5", "25.12", "TWD"))
        self.assertEqual(beans["peak_month"], "2026-10")
        self.assertEqual(beans["seasonality_index"], str(round(8100 / (sum(BEANS_MONTHLY) / 12), 2)))

    def test_close_variant_and_omitted_zero_volume_map_to_the_requested_keyword(self):
        self.research()
        rec = self.rows()["咖啡豆推薦"]
        self.assertEqual((rec["ads_volume"], rec["volume"], rec["ads_competition"]), ("0", "0", "LOW"))

    def test_search_console_marks_quick_wins_and_cannibalization(self):
        self.research()
        rec = self.rows()["咖啡豆推薦"]
        self.assertEqual((rec["gsc_position"], rec["quick_win"], rec["gsc_ctr_pct"]), ("8.4", "yes", "1.11"))
        self.assertEqual((rec["gsc_top_page"], rec["gsc_page_count"]), ("https://coffee.example/blog/a", "2"))
        self.assertIn("gsc", rec["discovered_by"])

    def test_serp_overlap_clusters_and_excludes_irrelevant(self):
        self.research()
        rows = self.rows()
        self.assertEqual(rows["咖啡豆"]["cluster_id"], rows["咖啡豆推薦"]["cluster_id"])
        self.assertNotEqual(rows["咖啡豆"]["cluster_id"], rows["手沖咖啡"]["cluster_id"])
        self.assertEqual(rows["咖啡機"]["cluster_id"], "")
        cluster = self.rows("clusters.csv", "cluster_id")[rows["咖啡豆"]["cluster_id"]]
        self.assertEqual((cluster["primary_keyword"], cluster["keyword_count"], cluster["cluster_volume"]), ("咖啡豆", "2", "5400"))
        self.assertEqual(cluster["serp_features"], "ai_overview;people_also_ask")
        self.assertEqual(rows["咖啡豆"]["serp_top_domains"], "a.tw;b.tw;c.tw")

    def test_the_top_pages_other_keywords_become_the_clusters_secondary_keywords(self):
        self.research()
        rows = self.rows()
        cluster = self.rows("clusters.csv", "cluster_id")[rows["咖啡豆"]["cluster_id"]]
        self.assertEqual(cluster["secondary_keywords"], "咖啡豆評價; 咖啡豆哪裡買")
        self.assertIn("top_page_of:咖啡豆", rows["咖啡豆哪裡買"]["discovered_by"])

    def test_autocomplete_suggestions_join_the_keyword_list(self):
        self.research()
        self.assertIn("google_autocomplete", self.rows()["咖啡豆新手"]["discovered_by"])

    def test_patterns_count_only_kept_keywords(self):
        self.research()
        pattern = self.rows("patterns.csv", "pattern")["beans [modifier]"]
        self.assertEqual((pattern["keyword_count"], pattern["pattern_volume"], pattern["keywords"]), ("2", "5400", "咖啡豆; 咖啡豆推薦"))

    def test_priority_score_formula(self):
        self.research()
        self.assertEqual(self.rows()["咖啡豆"]["priority_score"], str(round(5400 * 3 / 3 * 3 / 3 * (100 - 30) / 100)))

    def test_kept_lists_relevant_keywords_highest_volume_first(self):
        self.research()
        self.assertEqual((self.seo / "keywords" / "kept.txt").read_text().split(), ["手沖咖啡", "咖啡豆", "咖啡豆推薦"])

    def test_records_from_another_market_stay_out_of_the_build(self):
        self.research()
        before = self.rows()
        self.data("config", "--set", "location_code=2840", "--set", "language_code=en")
        self.kwr("build")
        self.assertNotIn("咖啡豆", self.rows())
        self.assertIn("咖啡豆推薦", before)
        self.assertIn("咖啡豆推薦", self.rows(), "Search Console rows belong to no market")

    def test_rerunning_keeps_judgments_and_adds_to_the_same_data(self):
        self.research()
        self.data("labs-ideas", "--seed", "手沖咖啡")
        self.kwr("build")
        self.assertEqual(self.rows()["咖啡豆"]["relevance"], "3")
        self.assertEqual(len(self.records("keyword_ideas")), 2)
        self.kwr("start", "--mode", "scoped", "--scope", "pour over gear")
        self.assertEqual([r["mode"] for r in json.loads((self.seo / "keywords" / "research.json").read_text())["runs"]], ["open", "scoped"])

    def test_check_passes_on_backed_numbers_and_rejects_the_rest(self):
        self.research()
        report = self.seo / "keywords" / "report.md"
        good = "| # | keyword | volume | kd | action |\n|---|---|---|---|---|\n| 1 | 咖啡豆 | 5,400 | 30 | new page |\n"
        total = self.rows("sources.csv", "file")["TOTAL"]["cost_usd"]
        report.write_text(good + f"\n| file | cost_usd |\n|---|---|\n| TOTAL | {total} |\n")
        self.kwr("check")
        report.write_text(good.replace("5,400", "6,000"))
        self.assertIn("volume '6,000' but keywords.csv has 5400", self.kwr("check", code=1))
        report.write_text("| keyword | est_traffic |\n|---|---|\n| 咖啡豆 | 1,200 |\n")
        self.assertIn("no CSV column backs", self.kwr("check", code=1))
        report.write_text("| keyword | volume |\n|---|---|\n| 咖啡豆粉 | 100 |\n")
        self.assertIn("not in keywords.csv", self.kwr("check", code=1))
        report.write_text(good)
        keywords = self.seo / "keywords" / "keywords.csv"
        keywords.write_text(keywords.read_text().replace("5400", "9999"))
        self.assertIn("stale or edited by hand", self.kwr("check", code=1))

    def test_judgments_outside_the_scale_are_rejected(self):
        self.research()
        (self.seo / "keywords" / "judgments.csv").write_text("keyword,relevance,business_value,note\n咖啡豆,5,3,\n")
        self.assertIn("relevance must be 0-3", self.kwr("build", code=1))


class Records(unittest.TestCase):
    def test_spaces_next_to_cjk_characters_do_not_split_a_keyword(self):
        self.assertEqual(records.norm("不限時間 咖啡廳"), records.norm("不限時間咖啡廳"))
        self.assertEqual(records.norm("ARThere Café 上 樓 看 看 咖啡"), "arthere café上樓看看咖啡")
        self.assertEqual(records.norm("louisa coffee 菜單"), records.norm("louisa coffee菜單"))
        self.assertEqual(records.norm("pour  over coffee"), "pour over coffee")

    def test_google_redirects_resolve_to_the_breadcrumb_site(self):
        redirect = "https://google.com/goto?url=CAES&gsessionid=x"
        self.assertEqual(records.page_identity({"url": redirect, "breadcrumb": "https://www.youtube.com · 2019年12月12日", "title": "t"}),
                         ("www.youtube.com", "https://www.youtube.com · 2019年12月12日|t"))
        self.assertEqual(records.page_identity({"url": redirect, "breadcrumb": "超過 40 人按讚 · 8 個月前", "title": "t"})[0], "")
        self.assertEqual(records.page_identity({"url": "https://a.tw/x/?utm_source=y#top"}), ("a.tw", "https://a.tw/x"))

    def test_the_top_pages_skip_social_posts_and_drop_tracking_parameters(self):
        with tempfile.TemporaryDirectory() as tmp:
            project = Project.create(tmp, "https://shop.tw", 2158, "zh-TW")
            items = [{"type": "organic", "rank_group": 1, "url": "https://www.threads.com/@a/post/1"},
                     {"type": "organic", "rank_group": 2, "url": "https://shop.tw/pour-over/?srsltid=abc&page=2"}]
            project.save_record("dataforseo", "serp", [{"request": {"keyword": "手沖 器具"}, "response": dfs([{"items": items}])}],
                                market=project.market)
            self.assertEqual(records.top_page_urls(project, "手沖器具"), ["https://shop.tw/pour-over?page=2"])


if __name__ == "__main__":
    unittest.main()
