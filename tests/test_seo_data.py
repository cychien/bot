import json
import os
import pathlib
import subprocess
import sys
import unittest
from unittest import mock

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

from seo_fakes import REAL_REQUIRE, SEO_DATA_SCRIPTS, SeoTestCase, config  # noqa: E402


class Project(SeoTestCase):
    def test_init_creates_a_committable_project_that_keeps_its_secrets_out(self):
        self.init()
        cfg = json.loads((self.seo / "config.json").read_text())
        self.assertEqual((cfg["site"], cfg["location_code"], cfg["language_code"]), ("https://www.coffee.example", 2158, "zh-TW"))
        self.assertEqual((self.seo / ".gitignore").read_text(), ".env\n")

    def test_commands_find_the_project_from_a_subfolder_and_refuse_outside_one(self):
        self.assertIn("no .seo/ project", self.data("status", code=1))
        self.init()
        (self.site / "src" / "pages").mkdir(parents=True)
        os.chdir(self.site / "src" / "pages")
        self.assertIn(str(self.seo), self.data("status"))

    def test_config_changes_only_known_settings(self):
        self.init()
        self.assertIn('"google_ads_customer_id": "999"', self.data("config", "--set", "google_ads_customer_id=999"))
        self.assertIn("key one of", self.data("config", "--set", "secret=1", code=1))


class Credentials(SeoTestCase):
    def test_a_projects_env_wins_over_the_skills_and_the_shell_wins_over_both(self):
        self.init()
        (self.seo / ".env").write_text("DATAFORSEO_LOGIN=client-login\n")
        cfg = config.load(self.seo / ".env")
        self.assertEqual(config.dataforseo_credentials(cfg), ("client-login", "dfs-secret"))
        with mock.patch.dict(os.environ, {"DATAFORSEO_LOGIN": "from-shell"}):
            self.assertEqual(config.dataforseo_credentials(config.load(self.seo / ".env")), ("from-shell", "dfs-secret"))

    def test_connect_without_a_terminal_hands_the_user_a_private_file(self):
        env_file = self.dir / "fresh" / ".env"
        with mock.patch.dict(os.environ, {"SEO_ENV_FILE": str(env_file)}), mock.patch("sys.stdin") as stdin:
            stdin.isatty.return_value = False
            self.assertIn("Fill DATAFORSEO_LOGIN and DATAFORSEO_PASSWORD", self.data("connect", "dataforseo", code=1))
            self.assertEqual(oct(env_file.stat().st_mode & 0o777), "0o600")
            env_file.write_text("DATAFORSEO_LOGIN=me@example.com\nDATAFORSEO_PASSWORD=dfs-secret\n")
            self.assertIn("DataForSEO connected, balance $49.50", self.data("connect", "dataforseo"))

    def test_connect_google_refuses_pasted_json_and_saves_only_into_its_target(self):
        self.assertIn("path of the downloaded JSON file", self.data("connect", "google", "--client-secret", '{"installed": {}}', code=1))
        self.init()
        downloads = self.dir / "Downloads"
        downloads.mkdir()
        (downloads / "client_secret_1.json").write_text(json.dumps({"installed": {"client_id": "client-id", "client_secret": "client-secret"}}))
        with mock.patch("pathlib.Path.home", return_value=self.dir), \
                mock.patch("seodata.google_auth.authorize", return_value={"refresh_token": "client-refresh"}):
            self.data("connect", "google", "--project", "--customer-id", "620-428-5554")
        project_env = (self.seo / ".env").read_text()
        self.assertIn("SEO_GOOGLE_REFRESH_TOKEN=client-refresh", project_env)
        self.assertIn("SEO_GOOGLE_ADS_CUSTOMER_ID=6204285554", project_env)
        self.assertNotIn("DATAFORSEO", project_env)
        self.assertIn("SEO_GOOGLE_REFRESH_TOKEN=refresh", self.env_file.read_text())

    def test_doctor_reports_each_source_and_names_the_access_problem(self):
        self.init()
        out = self.data("doctor")
        for line in ("dataforseo  ok", "google_ads  ok", "gsc         ok", f"project     {self.seo}"):
            self.assertIn(line, out)
        self.apis.ads_test_access_only = True
        self.assertIn("CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION", self.data("doctor"))
        self.apis.unverified = True
        self.assertIn("dataforseo  error", self.data("doctor", code=1))


class Fetching(SeoTestCase):
    def setUp(self):
        super().setUp()
        self.init()

    def test_gsc_finds_the_property_and_records_the_window_and_dimensions(self):
        self.data("gsc", "--dimensions", "query,page")
        record = self.records("query_page")[0]
        self.assertEqual(json.loads((self.seo / "config.json").read_text())["gsc_property"], "sc-domain:coffee.example")
        self.assertEqual(record["meta"]["property"], "sc-domain:coffee.example")
        self.assertEqual(len(record["calls"][0]["response"]["rows"]), 2)
        self.data("gsc", "--dimensions", "page", "--page", "https://coffee.example/shop", "--start", "2026-10-01", "--end", "2026-10-28")
        body = self.records("page")[0]["calls"][0]["request"]
        self.assertEqual((body["startDate"], body["endDate"]), ("2026-10-01", "2026-10-28"))
        self.assertEqual(body["dimensionFilterGroups"][0]["filters"][0]["expression"], "https://coffee.example/shop")

    def test_inspect_reports_index_status(self):
        out = self.data("inspect", "--url", "https://coffee.example/shop")
        self.assertIn("https://coffee.example/shop  PASS  Submitted and indexed", out)
        self.assertEqual(self.records("inspect")[0]["calls"][0]["request"]["siteUrl"], "sc-domain:coffee.example")

    def test_paid_fetches_record_their_market_and_pass_the_spend_gate(self):
        self.data("labs-ideas", "--seed", "咖啡豆")
        record = self.records("keyword_ideas")[0]
        self.assertEqual(record["market"], {"location_code": 2158, "language_code": "zh-TW"})
        (usd, service, detail), scope = self.approvals[0]
        self.assertAlmostEqual(usd, 0.012 + 0.00012 * 700)
        self.assertEqual((service, scope), ("DataForSEO", {"scope": None, "budget_usd": None}))

    def test_an_open_budget_scopes_the_approval_and_caps_the_spend(self):
        self.data("budget", "start", "0.15", "--for", "coffee research")
        self.data("labs-ideas", "--seed", "咖啡豆")
        scope = self.approvals[0][1]
        self.assertTrue(scope["scope"].endswith("#" + json.loads((self.seo / "budget.json").read_text())["current"]))
        self.assertEqual(scope["budget_usd"], 0.15)
        self.assertIn("budget", self.data("labs-ideas", "--seed", "咖啡豆", "--seed", "手沖咖啡", code=1))

    def test_keywords_come_from_a_file_and_fresh_ones_are_skipped(self):
        (self.site / "kept.txt").write_text("咖啡豆\n咖啡豆 推薦\n\n")
        self.data("serp", "--keywords-file", "kept.txt")
        self.assertEqual([c["request"]["keyword"] for c in self.records("serp")[0]["calls"]], ["咖啡豆", "咖啡豆推薦"])
        self.assertIn("every keyword was fetched within 30 days", self.data("serp", "--keywords-file", "kept.txt", "--stale-days", "30"))
        self.assertEqual(len(self.records("serp")), 1)
        self.assertTrue(all(t["resolve_goto_urls"] for t in (c["request"] for c in self.records("serp")[0]["calls"])))

    def test_google_ads_volume_uses_googles_language_code_and_caches_the_context(self):
        self.data("ads-metrics", "--keyword", "咖啡豆")
        self.data("dfs-volume", "--keyword", "咖啡豆")
        context = json.loads((self.seo / "config.json").read_text())["google_ads"]
        self.assertEqual((context["language_id"], context["currency_code"], context["location_name"]), ("1018", "TWD", "Taiwan"))
        self.assertEqual(self.records("historical_metrics")[0]["meta"]["currency_code"], "TWD")

    def test_an_empty_dataforseo_answer_is_retried(self):
        self.apis.empty_serp_answers = 1
        with mock.patch("seodata.sources.time.sleep"):
            self.data("serp", "--keyword", "咖啡豆")
        self.assertEqual(len(self.records("serp")[0]["calls"]), 1)

    def test_page_keywords_fall_through_pages_the_database_does_not_know(self):
        self.data("serp", "--keyword", "咖啡豆")
        self.apis.unknown_pages = {"https://a.tw/beans"}
        self.data("labs-page-keywords", "--keyword", "咖啡豆")
        targets = [c["request"]["target"] for c in self.records("page_keywords")[0]["calls"]]
        self.assertEqual(targets, ["https://a.tw/beans", "https://b.tw/top10"])

    def test_autocomplete_queries_google_in_the_market_for_free(self):
        self.data("autocomplete", "--seed", "咖啡豆")
        calls = self.records("autocomplete")[0]["calls"]
        self.assertIn({"q": "咖啡豆 推薦", "hl": "zh-TW", "gl": "tw"}, [c["request"] for c in calls])
        self.assertFalse(self.approvals)

    def test_records_keep_no_credentials(self):
        self.data("labs-ideas", "--seed", "咖啡豆")
        self.data("gsc")
        for path in (self.seo / "raw").iterdir():
            for secret in ("dfs-secret", "google-secret", "refresh", "Authorization"):
                self.assertNotIn(secret, path.read_text(), path.name)


class SpendGate(SeoTestCase):
    def setUp(self):
        super().setUp()
        self.init()

    def test_without_the_users_approval_a_paid_call_sends_nothing(self):
        with mock.patch("seodata.commands.spend.require", new=REAL_REQUIRE), mock.patch("sys.stdin") as stdin:
            stdin.isatty.return_value = False
            self.assertIn("needs the user's approval", self.data("labs-ideas", "--seed", "咖啡豆", code=1))
        self.assertFalse([c for c in self.apis.calls if "dataforseo" in c[1]])
        self.assertFalse(self.records())

    def test_estimate_mode_prices_paid_calls_and_runs_nothing(self):
        with mock.patch("seodata.commands.spend.require", new=REAL_REQUIRE), mock.patch.dict(os.environ, {"GUARD_SPEND_ESTIMATE": "1"}):
            priced = json.loads(self.data("labs-ideas", "--seed", "咖啡豆").strip().splitlines()[-1])
            free = json.loads(self.data("gsc").strip().splitlines()[-1])
        self.assertEqual((priced["usd"], priced["service"]), (0.096, "DataForSEO"))
        self.assertEqual(free["usd"], 0)
        self.assertFalse(self.apis.calls)

    def test_estimate_prices_a_whole_run_and_proposes_a_budget(self):
        out = self.data("estimate", "--seeds", "20", "--heads", "5", "--competitors", "3", "--kept", "150", "--serp", "100",
                        "--page-keywords", "10")
        self.assertIn("labs-page-keywords       30", out)
        self.assertIn("DataForSEO total                            $1.79", out)
        self.assertIn("budget to propose: $2.50", out)


class Entrypoint(unittest.TestCase):
    def test_help_runs_from_any_directory_and_carries_the_spend_marker(self):
        script = SEO_DATA_SCRIPTS / "seo_data.py"
        self.assertIn("# guard: spend-gate", script.read_text()[:4096])
        r = subprocess.run([sys.executable, str(script), "-h"], capture_output=True, text=True, cwd="/")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("labs-page-keywords", r.stdout)

    def test_the_example_lists_every_variable_the_cli_reads_all_blank(self):
        example = pathlib.Path(SEO_DATA_SCRIPTS).parent / ".env.example"
        self.assertEqual(config.read_env(example), {var: "" for var in config.ENV_FIELDS})


if __name__ == "__main__":
    unittest.main()
