import contextlib
import csv
import io
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import unittest
import urllib.parse
from unittest import mock

SCRIPTS = pathlib.Path(__file__).resolve().parents[1] / "skills" / "seo" / "keyword-research" / "scripts"
sys.path.insert(0, str(SCRIPTS))

import kwr  # noqa: E402
from kwrlib import config, google_auth  # noqa: E402
from kwrlib import spend as spend_module  # noqa: E402

REAL_REQUIRE = spend_module.require
from kwrlib.http import ApiError  # noqa: E402

MONTH_NAMES = ["JANUARY", "FEBRUARY", "MARCH", "APRIL", "MAY", "JUNE", "JULY", "AUGUST", "SEPTEMBER", "OCTOBER", "NOVEMBER", "DECEMBER"]
LAST_12 = [(2025, 11), (2025, 12)] + [(2026, m) for m in range(1, 11)]
BEANS_MONTHLY = [4400] * 9 + [5400, 6600, 8100]
SHARED = ["https://a.tw/beans", "https://b.tw/top10", "https://c.tw/guide"]
SERPS = {
    "咖啡豆": SHARED + ["https://d.tw/shop", "https://e.tw/x"],
    "咖啡豆推薦": SHARED + ["https://f.tw/list"],
    "手沖咖啡": ["https://g.tw/pour", "https://h.tw/how", "https://i.tw/video"],
}
LABS_ITEMS = [
    ("咖啡豆", 5400, 30, "commercial"),
    ("咖啡豆推薦", 2900, 25, "commercial"),
    ("手沖咖啡", 8100, 40, "informational"),
    ("咖啡機", 12100, 55, "transactional"),
]


def dfs(result, cost=0.01):
    return {"status_code": 20000, "status_message": "Ok.", "cost": cost,
            "tasks": [{"status_code": 20000, "status_message": "Ok.", "cost": cost, "result": result}]}


def labs_item(keyword, volume, kd, intent):
    return {"keyword": keyword, "keyword_info": {"search_volume": volume},
            "keyword_properties": {"keyword_difficulty": kd}, "search_intent_info": {"main_intent": intent}}


def serp_item(rank, url, keyword, resolved):
    host, _, path = url.removeprefix("https://").partition("/")
    if resolved:
        return {"type": "organic", "rank_group": rank, "domain": host, "title": f"title of {path}", "url": f"{url}/?srsltid=s{rank}"}
    return {"type": "organic", "rank_group": rank, "domain": "google.com", "title": f"title of {path}",
            "url": f"https://google.com/goto?url=token-{rank}-{keyword}&gsessionid=session",
            "breadcrumb": f"https://{host} › {path}"}


def ads_metrics(avg, monthly):
    return {"avgMonthlySearches": str(avg), "competition": "HIGH", "lowTopOfPageBidMicros": "8500000",
            "highTopOfPageBidMicros": "25120000",
            "monthlySearchVolumes": [{"year": str(y), "month": MONTH_NAMES[m - 1], "monthlySearches": str(v)}
                                     for (y, m), v in zip(LAST_12, monthly)]}


class FakeApis:
    def __init__(self):
        self.calls = []
        self.unverified = False
        self.empty_serp_answers = 0
        self.ads_test_access_only = False
        self.unknown_pages = set()

    def __call__(self, method, url, headers=None, json_body=None, form=None, **_):
        self.calls.append((method, url, headers, json_body, form))
        if url == google_auth.TOKEN_URL:
            return {"access_token": "access", "expires_in": 3600}
        if "api.dataforseo.com" in url:
            return self.dataforseo(url.split("/v3/", 1)[1], (json_body or [{}])[0])
        if "googleads.googleapis.com" in url:
            if self.ads_test_access_only:
                failure = {"error": {"code": 403, "status": "PERMISSION_DENIED", "details": [{"errors": [{
                    "errorCode": {"authorizationError": "CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION"},
                    "message": "The Google Cloud project is only approved for use with test accounts."}]}]}}
                raise ApiError(f"{method} {url} -> HTTP 403: {json.dumps(failure)}")
            return self.google_ads(url, json_body)
        if url.startswith("https://suggestqueries.google.com/"):
            query = urllib.parse.parse_qs(urllib.parse.urlsplit(url).query)
            assert query["gl"] == ["tw"] and query["hl"] == ["zh-TW"], url
            q = query["q"][0]
            return [q, ["咖啡豆", "咖啡豆 新手", "咖啡豆 保存"]] if q.strip() == "咖啡豆" else [q, []]
        if url.endswith("/webmasters/v3/sites"):
            return {"siteEntry": [{"siteUrl": "sc-domain:coffee.example", "permissionLevel": "siteOwner"}]}
        if "searchAnalytics/query" in url:
            assert "sc-domain%3Acoffee.example" in url, url
            if json_body["dimensions"] == ["query"]:
                return {"rows": [{"keys": ["咖啡豆推薦"], "clicks": 10, "impressions": 900, "ctr": 0.0111, "position": 8.43}]}
            return {"rows": [{"keys": ["咖啡豆推薦", "https://coffee.example/blog/a"], "clicks": 8, "impressions": 700},
                             {"keys": ["咖啡豆推薦", "https://coffee.example/shop"], "clicks": 2, "impressions": 200}]}
        raise AssertionError(f"unexpected call {method} {url}")

    def dataforseo(self, path, task):
        if path == "appendix/user_data":
            return dfs([{"money": {"balance": 49.5}}], cost=0)
        if path == "keywords_data/google_ads/languages":
            if self.unverified:
                return {"status_code": 40104, "status_message": "Please verify your account before using the API.", "tasks": None}
            return dfs([{"language_name": "Chinese (Traditional)", "language_code": "zh-TW"}], cost=0)
        if path.startswith(("dataforseo_labs", "serp")) and "language_code" in task:
            assert task["language_code"] == "zh-TW", task
        if path.endswith("keyword_ideas/live"):
            return dfs([{"items": [labs_item(*i) for i in LABS_ITEMS]}], cost=0.0961)
        if path.endswith("search_volume/live"):
            assert task["language_code"] == "zh_TW", task
            volumes = {"咖啡豆": 4400, "咖啡豆推薦": 2900}
            return dfs([{"keyword": k, "search_volume": volumes.get(k), "cpc": 0.42,
                         "monthly_searches": [{"year": y, "month": m, "search_volume": 2900} for y, m in LAST_12]}
                        for k in task["keywords"]], cost=0.09)
        if path.endswith("bulk_keyword_difficulty/live"):
            return dfs([{"items": [{"keyword": k, "keyword_difficulty": 33} for k in task["keywords"]]}])
        if path.endswith("ranked_keywords/live") and task.get("tag"):
            assert task["filters"] == [["ranked_serp_element.serp_item.rank_group", "<=", 5]], task
            if task["target"] in self.unknown_pages:
                return dfs([{"items_count": 0, "items": None, "metrics": None}], cost=0.012)
            assert task["target"] == "https://b.tw/top10" if self.unknown_pages else task["target"] == "https://a.tw/beans", task
            return dfs([{"items": [{"keyword_data": labs_item("咖啡豆 評價", 720, 12, "commercial")},
                                   {"keyword_data": labs_item("咖啡豆哪裡買", 480, 9, "transactional")}]}], cost=0.024)
        if path.endswith("serp_competitors/live"):
            return dfs([{"items": [{"domain": "a.tw", "avg_position": 2.5, "median_position": 2, "rating": 120, "etv": 950.4, "keywords_count": 3}]}])
        if path.endswith("organic/live/advanced"):
            if self.empty_serp_answers:
                self.empty_serp_answers -= 1
                return {"status_code": 20000, "status_message": "Ok.", "cost": 0, "tasks": []}
            items = [serp_item(i, u, task["keyword"], task.get("resolve_goto_urls")) for i, u in enumerate(SERPS[task["keyword"]], 1)]
            return dfs([{"item_types": ["organic", "people_also_ask", "ai_overview"], "items": items}], cost=0.002)
        raise AssertionError(f"unexpected DataForSEO path {path}")

    def google_ads(self, url, body):
        if url.endswith("googleAds:search"):
            query = body["query"]
            if "language_constant" in query:
                assert "'zh_TW'" in query, query
                return {"results": [{"languageConstant": {"resourceName": "languageConstants/1018", "id": "1018"}}]}
            if "geo_target_constant" in query:
                return {"results": [{"geoTargetConstant": {"id": "2158", "name": "Taiwan"}}]}
            return {"results": [{"customer": {"currencyCode": "TWD"}}]}
        if url.endswith(":generateKeywordHistoricalMetrics"):
            if body["keywords"] == ["seo"]:
                return {"results": [{"text": "seo", "keywordMetrics": {"avgMonthlySearches": "1000"}}]}
            assert body["language"] == "languageConstants/1018" and body["geoTargetConstants"] == ["geoTargetConstants/2158"], body
            results = []
            if "咖啡豆" in body["keywords"]:
                results.append({"text": "咖啡豆", "keywordMetrics": ads_metrics(5400, BEANS_MONTHLY)})
            if "咖啡豆推薦" in body["keywords"]:
                results.append({"text": "咖啡豆 推薦", "closeVariants": ["咖啡豆推薦"], "keywordMetrics": {"competition": "LOW"}})
            return {"results": results}
        raise AssertionError(f"unexpected Google Ads call {url}")


class KeywordResearchCli(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = pathlib.Path(self.tmp.name)
        self.env_file = self.dir / ".env"
        self.env_file.write_text(
            "# shared by the SEO skills\n"
            "DATAFORSEO_LOGIN=login\nDATAFORSEO_PASSWORD='dfs-secret'\n"
            "KWR_GOOGLE_CLIENT_ID=cid\nKWR_GOOGLE_CLIENT_SECRET=google-secret\nKWR_GOOGLE_REFRESH_TOKEN=refresh\n"
            "KWR_GOOGLE_ADS_CUSTOMER_ID=1234567890\nOTHER_SKILL_KEY=kept\n")
        self.apis = FakeApis()
        isolated = {var: "" for var in config.ENV_FIELDS}
        self.approvals = []
        patches = [mock.patch.dict(os.environ, {**isolated, "KWR_ENV_FILE": str(self.env_file), "GUARD_SPEND_ESTIMATE": ""}),
                   mock.patch("kwrlib.http.request", new=self.apis),
                   mock.patch("kwrlib.commands.spend.require", side_effect=lambda *a, **k: self.approvals.append((a, k))),
                   mock.patch("kwrlib.commands.time.sleep")]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)
        self.run_dir = self.dir / "run"

    def tearDown(self):
        self.tmp.cleanup()

    def kwr(self, *args, code=0):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            try:
                result = kwr.main([str(a) for a in args])
            except SystemExit as e:
                result = e.code if isinstance(e.code, int) else 1
                if not isinstance(e.code, int):
                    print(e.code, file=sys.stderr)
        self.assertEqual(result, code, f"stdout:\n{out.getvalue()}\nstderr:\n{err.getvalue()}")
        return out.getvalue() + err.getvalue()

    def rows(self, name="keywords.csv", key="keyword"):
        return {r[key]: r for r in csv.DictReader(io.StringIO((self.run_dir / name).read_text()))}

    def research(self, budget=5):
        self.kwr("init", "--name", "coffee", "--mode", "open", "--site", "https://www.coffee.example",
                 "--seed", "咖啡豆", "--budget", budget, "--dir", self.run_dir)
        self.kwr("labs-ideas", "--run", self.run_dir)
        self.kwr("labs-competitors", "--run", self.run_dir)
        self.kwr("gsc", "--run", self.run_dir)
        self.kwr("autocomplete", "--run", self.run_dir)
        (self.run_dir / "judgments.csv").write_text(
            "keyword,relevance,business_value,note,pattern\n咖啡豆,3,3,,beans [modifier]\n咖啡豆推薦,3,2,,beans [modifier]\n"
            "手沖咖啡,2,1,,\n咖啡機,0,,out of scope,beans [modifier]\n咖啡豆 評價,2,2,,\n")
        self.kwr("ads-metrics", "--run", self.run_dir, "--kept")
        self.kwr("dfs-volume", "--run", self.run_dir, "--kept")
        self.kwr("labs-difficulty", "--run", self.run_dir, "--keyword", "咖啡豆推薦")
        self.kwr("serp", "--run", self.run_dir, "--kept")
        self.kwr("labs-page-keywords", "--run", self.run_dir, "--keyword", "咖啡豆")
        self.kwr("build", "--run", self.run_dir)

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

    def test_an_empty_dataforseo_answer_is_retried_not_saved_as_data(self):
        self.apis.empty_serp_answers = 1
        with mock.patch("kwrlib.sources.time.sleep"):
            self.research()
        self.assertEqual(self.rows()["咖啡豆"]["serp_top_domains"], "a.tw;b.tw;c.tw")
        serp_calls = [c for c in self.apis.calls if c[1].endswith("organic/live/advanced")]
        self.assertEqual(len(serp_calls), len(SERPS) + 1)

    def test_priority_score_formula(self):
        self.research()
        self.assertEqual(self.rows()["咖啡豆"]["priority_score"], str(round(5400 * 3 / 3 * 3 / 3 * (100 - 30) / 100)))

    def test_check_passes_on_backed_numbers_and_rejects_the_rest(self):
        self.research()
        report = self.run_dir / "report.md"
        good = "| # | keyword | volume | kd | action |\n|---|---|---|---|---|\n| 1 | 咖啡豆 | 5,400 | 30 | new page |\n"
        total = self.rows("sources.csv", "file")["TOTAL"]["cost_usd"]
        report.write_text(good + f"\n| file | cost_usd |\n|---|---|\n| TOTAL | {total} |\n")
        self.kwr("check", "--run", self.run_dir)

        report.write_text(good.replace("5,400", "6,000"))
        self.assertIn("volume '6,000' but keywords.csv has 5400", self.kwr("check", "--run", self.run_dir, code=1))

        report.write_text("| keyword | est_traffic |\n|---|---|\n| 咖啡豆 | 1,200 |\n")
        self.assertIn("no CSV column backs", self.kwr("check", "--run", self.run_dir, code=1))

        report.write_text("| keyword | volume |\n|---|---|\n| 咖啡豆粉 | 100 |\n")
        self.assertIn("not in keywords.csv", self.kwr("check", "--run", self.run_dir, code=1))

        report.write_text(good)
        keywords = self.run_dir / "keywords.csv"
        keywords.write_text(keywords.read_text().replace("5400", "9999"))
        self.assertIn("stale or edited by hand", self.kwr("check", "--run", self.run_dir, code=1))

    def test_every_paid_call_goes_through_the_spend_gate_with_its_price_and_run_budget(self):
        self.research()
        ideas = next((a, k) for a, k in self.approvals if a[2].startswith("keyword_ideas"))
        self.assertAlmostEqual(ideas[0][0], 0.012 + 0.00012 * 700)
        self.assertEqual(ideas[0][1], "DataForSEO")
        self.assertEqual(ideas[1], {"scope": str(self.run_dir.resolve()), "budget_usd": 5.0})
        priced = {a[2].split(",")[0] for a, _ in self.approvals}
        self.assertEqual(priced, {"keyword_ideas", "serp_competitors", "search_volume", "keyword_difficulty", "serp", "page_keywords"})

    def test_without_the_users_approval_a_paid_call_sends_nothing(self):
        self.kwr("init", "--name", "coffee", "--mode", "open", "--seed", "咖啡豆", "--budget", "5", "--dir", self.run_dir)
        with mock.patch("kwrlib.commands.spend.require", new=REAL_REQUIRE), mock.patch("sys.stdin") as stdin, \
                mock.patch.dict(os.environ, {"GUARD_HOME": str(self.dir / "guard")}):
            stdin.isatty.return_value = False
            self.assertIn("needs the user's approval", self.kwr("labs-ideas", "--run", self.run_dir, code=1))
        self.assertFalse([c for c in self.apis.calls if "dataforseo" in c[1]])
        self.assertEqual(list((self.run_dir / "raw").iterdir()), [])

    def test_estimate_mode_prices_paid_calls_and_runs_nothing(self):
        self.kwr("init", "--name", "coffee", "--mode", "open", "--seed", "咖啡豆", "--budget", "5", "--dir", self.run_dir)
        with mock.patch("kwrlib.commands.spend.require", new=REAL_REQUIRE), \
                mock.patch.dict(os.environ, {"GUARD_SPEND_ESTIMATE": "1"}):
            priced = json.loads(self.kwr("labs-ideas", "--run", self.run_dir).strip().splitlines()[-1])
            free = json.loads(self.kwr("build", "--run", self.run_dir).strip().splitlines()[-1])
        self.assertEqual((priced["usd"], priced["service"], priced["budget_usd"]), (0.096, "DataForSEO", 5.0))
        self.assertEqual(free["usd"], 0)
        self.assertFalse((self.run_dir / "keywords.csv").exists())
        self.assertFalse(self.apis.calls)

    def test_serp_requests_resolve_googles_redirect_links(self):
        self.research()
        serp_tasks = [c[3][0] for c in self.apis.calls if c[1].endswith("organic/live/advanced")]
        self.assertTrue(serp_tasks and all(t["resolve_goto_urls"] is True for t in serp_tasks))
        self.assertEqual(self.rows()["咖啡豆"]["serp_top_domains"], "a.tw;b.tw;c.tw")

    def test_autocomplete_suggestions_join_the_keyword_list(self):
        self.research()
        rows = self.rows()
        self.assertIn("google_autocomplete", rows["咖啡豆新手"]["discovered_by"])
        self.assertIn("google_autocomplete", rows["咖啡豆保存"]["discovered_by"])

    def test_the_first_results_other_keywords_become_the_clusters_secondary_keywords(self):
        self.research()
        rows = self.rows()
        cluster = self.rows("clusters.csv", "cluster_id")[rows["咖啡豆"]["cluster_id"]]
        self.assertEqual(cluster["secondary_keywords"], "咖啡豆評價; 咖啡豆哪裡買")
        self.assertIn("top_page_of:咖啡豆", rows["咖啡豆哪裡買"]["discovered_by"])

    def test_a_page_the_database_does_not_know_falls_through_to_the_next_ranked_page(self):
        self.apis.unknown_pages = {"https://a.tw/beans"}
        self.research()
        targets = [c[3][0]["target"] for c in self.apis.calls if c[1].endswith("ranked_keywords/live")]
        self.assertEqual(targets, ["https://a.tw/beans", "https://b.tw/top10"])
        cluster = self.rows("clusters.csv", "cluster_id")[self.rows()["咖啡豆"]["cluster_id"]]
        self.assertEqual(cluster["secondary_keywords"], "咖啡豆評價; 咖啡豆哪裡買")

    def test_patterns_count_only_kept_keywords(self):
        self.research()
        pattern = self.rows("patterns.csv", "pattern")["beans [modifier]"]
        self.assertEqual((pattern["keyword_count"], pattern["pattern_volume"], pattern["keywords"]), ("2", "5400", "咖啡豆; 咖啡豆推薦"))
        self.assertEqual(self.rows()["咖啡豆"]["pattern"], "beans [modifier]")

    def test_estimate_prices_a_whole_run_and_proposes_a_budget(self):
        out = self.kwr("estimate", "--seeds", "20", "--heads", "5", "--competitors", "3", "--kept", "150", "--serp", "100",
                       "--page-keywords", "10")
        self.assertIn("labs-page-keywords       30", out)
        self.assertIn("DataForSEO total                            $1.79", out)
        self.assertIn("budget to propose: $2.50", out)

    def test_budget_blocks_paid_calls_before_spending(self):
        self.kwr("init", "--name", "coffee", "--mode", "scoped", "--seed", "咖啡豆", "--budget", "0.05", "--dir", self.run_dir)
        out = self.kwr("labs-ideas", "--run", self.run_dir, code=1)
        self.assertIn("budget", out)
        self.assertEqual(list((self.run_dir / "raw").iterdir()), [])

    def test_records_keep_no_credentials(self):
        self.research()
        for path in (self.run_dir / "raw").iterdir():
            text = path.read_text()
            for secret in ("dfs-secret", "google-secret", "refresh", "Authorization"):
                self.assertNotIn(secret, text, path.name)

    def test_judgments_outside_the_scale_are_rejected(self):
        self.research()
        (self.run_dir / "judgments.csv").write_text("keyword,relevance,business_value,note\n咖啡豆,5,3,\n")
        self.assertIn("relevance must be 0-3", self.kwr("build", "--run", self.run_dir, code=1))

    def test_connect_without_a_terminal_hands_the_user_a_private_file(self):
        env_file = self.dir / "fresh" / ".env"
        with mock.patch.dict(os.environ, {"KWR_ENV_FILE": str(env_file)}), mock.patch("sys.stdin") as stdin:
            stdin.isatty.return_value = False
            self.assertIn("Fill DATAFORSEO_LOGIN and DATAFORSEO_PASSWORD", self.kwr("connect", "dataforseo", code=1))
            self.assertEqual(oct(env_file.stat().st_mode & 0o777), "0o600")
            self.assertEqual(env_file.read_text(), "DATAFORSEO_LOGIN=''\nDATAFORSEO_PASSWORD=''\n")
            env_file.write_text("DATAFORSEO_LOGIN=me@example.com\nDATAFORSEO_PASSWORD=dfs-secret\n")
            self.assertIn("DataForSEO connected, balance $49.5", self.kwr("connect", "dataforseo"))

    def test_the_env_file_sits_beside_the_example_in_the_skill_folder(self):
        with mock.patch.dict(os.environ, {"KWR_ENV_FILE": ""}):
            self.assertEqual(config.env_file(), SCRIPTS.parent / ".env")

    def test_process_environment_overrides_the_env_file(self):
        with mock.patch.dict(os.environ, {"DATAFORSEO_LOGIN": "from-shell"}):
            self.assertEqual(config.dataforseo_credentials(config.load()), ("from-shell", "dfs-secret"))

    def test_connect_google_refuses_pasted_json_and_finds_the_download(self):
        self.assertIn("path of the downloaded JSON file", self.kwr("connect", "google", "--client-secret", '{"installed": {}}', code=1))
        downloads = self.dir / "Downloads"
        downloads.mkdir()
        (downloads / "client_secret_123.json").write_text(json.dumps({"installed": {"client_id": "new-id", "client_secret": "new-secret"}}))
        with mock.patch("pathlib.Path.home", return_value=self.dir), \
                mock.patch("kwrlib.google_auth.authorize", return_value={"refresh_token": "new-refresh"}) as authorize:
            out = self.kwr("connect", "google", "--customer-id", "620-428-5554")
        authorize.assert_called_once_with("new-id", "new-secret")
        self.assertIn("client_secret_123.json", out)
        saved = self.env_file.read_text()
        self.assertIn("KWR_GOOGLE_REFRESH_TOKEN=new-refresh\n", saved)
        self.assertIn("KWR_GOOGLE_ADS_CUSTOMER_ID=6204285554\n", saved)
        self.assertIn("# shared by the SEO skills\n", saved)
        self.assertIn("OTHER_SKILL_KEY=kept\n", saved)
        self.assertEqual(oct(self.env_file.stat().st_mode & 0o777), "0o600")

    def test_doctor_fails_an_account_the_api_still_refuses(self):
        self.apis.unverified = True
        self.assertIn("dataforseo  error    DataForSEO keywords_data/google_ads/languages: 40104", self.kwr("doctor", code=1))

    def test_doctor_names_the_google_ads_access_problem(self):
        self.apis.ads_test_access_only = True
        out = self.kwr("doctor")
        self.assertIn("google_ads  error    Google Ads generateKeywordHistoricalMetrics: CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION: "
                      "The Google Cloud project is only approved for use with test accounts.", out)
        self.assertIn("Google Ads API step 4", out)

    def test_doctor_reports_each_source(self):
        out = self.kwr("doctor")
        self.assertIn("dataforseo  ok", out)
        self.assertIn("google_ads  ok", out)
        self.assertIn("gsc         ok", out)


class KeywordNormalization(unittest.TestCase):
    def test_spaces_between_cjk_characters_do_not_split_a_keyword(self):
        from kwrlib.build import norm
        self.assertEqual(norm("不限時間 咖啡廳"), norm("不限時間咖啡廳"))
        self.assertEqual(norm("ARThere Café 上 樓 看 看 咖啡"), "arthere café上樓看看咖啡")
        self.assertEqual(norm("pour  over coffee"), "pour over coffee")
        self.assertEqual(norm("louisa coffee 菜單"), norm("louisa coffee菜單"))
        self.assertEqual(norm("iphone 15 保護殼"), "iphone 15保護殼")


class SerpPageIdentity(unittest.TestCase):
    def test_google_redirects_resolve_to_the_breadcrumb_site(self):
        from kwrlib.build import _page_identity
        redirect = "https://google.com/goto?url=CAES&gsessionid=x"
        self.assertEqual(_page_identity({"url": redirect, "breadcrumb": "https://www.youtube.com · 2019年12月12日", "title": "t"}),
                         ("www.youtube.com", "https://www.youtube.com · 2019年12月12日|t"))
        self.assertEqual(_page_identity({"url": redirect, "breadcrumb": "超過 40 人按讚 · 8 個月前", "title": "t"})[0], "")
        self.assertEqual(_page_identity({"url": "https://a.tw/x/#top"}), ("a.tw", "https://a.tw/x"))


class EnvExample(unittest.TestCase):
    def test_the_example_lists_every_variable_the_cli_reads_all_blank(self):
        example = SCRIPTS.parent / ".env.example"
        self.assertEqual(config._read(example), {var: "" for var in config.ENV_FIELDS})

    def test_the_example_ships_with_the_repo(self):
        r = subprocess.run(["git", "check-ignore", "-q", str(SCRIPTS.parent / ".env.example")], cwd=SCRIPTS)
        self.assertEqual(r.returncode, 1, ".env.example is git-ignored")


class TopPage(unittest.TestCase):
    def test_the_top_page_skips_social_posts_and_drops_tracking_parameters(self):
        from kwrlib import build
        from kwrlib.store import Run
        with tempfile.TemporaryDirectory() as tmp:
            run = Run.create(pathlib.Path(tmp) / "run", {"created_at": "x", "budget_usd": 1})
            items = [{"type": "organic", "rank_group": 1, "url": "https://www.threads.com/@a/post/1"},
                     {"type": "organic", "rank_group": 2, "url": "https://shop.tw/pour-over/?srsltid=abc&page=2"}]
            run.save_record("dataforseo", "serp", [{"request": {"keyword": "手沖 器具"}, "response": dfs([{"items": items}])}])
            self.assertEqual(build.top_page_urls(run, "手沖器具"), ["https://shop.tw/pour-over?page=2"])


class KeywordResearchEntrypoint(unittest.TestCase):
    def test_help_runs_from_any_directory(self):
        with tempfile.TemporaryDirectory() as tmp:
            r = subprocess.run([sys.executable, str(SCRIPTS / "kwr.py"), "-h"], capture_output=True, text=True, cwd=tmp)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("labs-ideas", r.stdout)


if __name__ == "__main__":
    unittest.main()
