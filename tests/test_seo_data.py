import json
import os
import pathlib
import re
import shlex
import subprocess
import sys
import unittest
from unittest import mock

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

from seo_fakes import GATEWAY_TOKEN, GATEWAY_URL, REAL_REQUIRE, SEO_DATA_SCRIPTS, SeoTestCase, config  # noqa: E402
from seodata import gateway  # noqa: E402


class Project(SeoTestCase):
    def test_init_creates_a_committable_project_that_keeps_its_secrets_out(self):
        self.init()
        cfg = json.loads((self.seo / "config.json").read_text())
        self.assertEqual((cfg["site"], cfg["location_code"], cfg["language_code"]), ("https://www.coffee.example", 2158, "zh-TW"))
        self.assertEqual((self.seo / ".gitignore").read_text(), ".env\n")

    def git(self, *args, cwd=None):
        subprocess.run(["git", *args], cwd=cwd or self.site, check=True, capture_output=True)

    def test_init_says_how_to_keep_the_project_out_of_commits_without_a_committed_ignore_file(self):
        self.git("init", "-q")
        out = self.data("init", "--site", "https://www.coffee.example")
        self.assertIn("/.seo/ to .git/info/exclude", out)
        self.assertFalse((self.site / ".gitignore").exists())

    def test_a_worktree_uses_the_main_checkouts_project(self):
        self.git("init", "-q")
        (self.site / "index.html").write_text("<h1>Coffee</h1>\n")
        self.git("add", "-A")
        self.git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "site")
        self.init()
        (self.site / ".git" / "info" / "exclude").write_text("/.seo/\n")
        self.git("worktree", "add", "-q", str(self.dir / "site-wt"))
        os.chdir(self.dir / "site-wt")
        self.assertIn(str(self.seo), self.data("status"))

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


class Gateway(SeoTestCase):
    """With a gateway connected, DataForSEO goes through it and this machine holds no DataForSEO credentials."""

    def setUp(self):
        super().setUp()
        secrets = ("DATAFORSEO_", "SEO_GOOGLE_CLIENT_", "SEO_GOOGLE_REFRESH_")
        self.env_file.write_text("\n".join(line for line in self.env_file.read_text().splitlines() if not line.startswith(secrets)) + "\n")
        patch = mock.patch.dict(os.environ, {"BOT_GATEWAY_URL": f"{GATEWAY_URL}/", "BOT_TOKEN": GATEWAY_TOKEN})
        patch.start()
        self.addCleanup(patch.stop)
        self.init()

    def test_paid_calls_go_to_the_gateway_with_its_token_and_never_to_dataforseo(self):
        self.data("labs-ideas", "--seed", "咖啡豆")
        urls = [url for _, url, *_ in self.apis.calls]
        self.assertIn(f"{GATEWAY_URL}/v1/dataforseo/keyword-ideas", urls)
        self.assertFalse([url for url in urls if "api.dataforseo.com" in url])
        self.assertEqual(self.apis.run_headers, [None])
        self.assertEqual(self.records("keyword_ideas")[0]["calls"][0]["endpoint"], "dataforseo_labs/google/keyword_ideas/live")
        for path in (self.seo / "raw").iterdir():
            self.assertNotIn(GATEWAY_TOKEN, path.read_text(), path.name)

    def test_a_run_token_rides_along_from_the_cloud_or_from_this_sessions_grant(self):
        with mock.patch.dict(os.environ, {"BOT_RUN_TOKEN": "sr_from-the-orchestrator"}):
            self.data("labs-ideas", "--seed", "咖啡豆")
        gateway.save_grant("r-1", {"grant": "g_1", "run_token": "sr_saved-for-the-session"}, [("claude", "s-42")])
        with mock.patch.dict(os.environ, {"CLAUDE_CODE_SESSION_ID": "s-42"}):
            self.data("labs-ideas", "--seed", "手沖咖啡")
        with mock.patch.dict(os.environ, {"CLAUDE_CODE_SESSION_ID": "s-other"}):
            self.data("labs-ideas", "--seed", "咖啡機")
        self.assertEqual(self.apis.run_headers, ["sr_from-the-orchestrator", "sr_saved-for-the-session", None])

    def test_each_call_names_the_agent_session_it_works_for_so_the_gateway_can_record_it(self):
        for var in ("CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "GEMINI_SESSION_ID"):
            os.environ.pop(var, None)
        self.data("labs-ideas", "--seed", "咖啡豆")
        with mock.patch.dict(os.environ, {"CLAUDE_CODE_SESSION_ID": "s-42"}):
            self.data("labs-ideas", "--seed", "手沖咖啡")
        self.assertEqual(self.apis.session_headers, [(None, None), ("claude", "s-42")])

    def test_the_gateway_alone_approves_the_spending_so_the_local_gate_asks_nothing(self):
        self.data("labs-ideas", "--seed", "咖啡豆")
        (usd, service, detail), _ = self.approvals[0]
        self.assertEqual((usd, service), (0, "DataForSEO through the gateway"))
        self.assertIn("the gateway prices it", detail)

    def test_a_held_call_names_the_approval_link(self):
        self.apis.gateway_holds = True
        out = self.data("labs-ideas", "--seed", "咖啡豆", code=1)
        self.assertIn(f"gateway: Needs the user's approval. Approve this one call ($0.10) with the user's passkey at {GATEWAY_URL}/approve/t_abc", out)
        self.assertIn("end your turn, and rerun once it wakes you with exit 0", out)
        self.assertIn("until --exit 0 --exit 3 --every 5s --confirm 1 -- python3 -I ", out)
        self.assertIn("gateway.py decided t_abc", out)
        self.apis.gateway_grant = {"id": "g_1", "status": "pending", "cap_usd": 1.0, "spent_usd": 0}
        out = self.data("labs-ideas", "--seed", "咖啡豆", code=1)
        self.assertIn("This run's spending grant is waiting for the user", out)
        self.assertIn("gateway.py decided g_1", out)

    def test_the_wait_command_it_prints_runs_beside_the_skills_own_http_module(self):
        self.apis.gateway_holds = True
        out = self.data("labs-ideas", "--seed", "咖啡豆", code=1)
        argv = shlex.split(re.search(r"-- (python3 .*? decided t_abc)", out).group(1))
        self.assertTrue((pathlib.Path(argv[-3]).parent / "http.py").exists())
        env = {**os.environ, "BOT_GATEWAY_URL": "http://127.0.0.1:9", "BOT_TOKEN": "sg_x"}
        ran = subprocess.run([sys.executable, *argv[1:]], capture_output=True, text=True, env=env, timeout=30)
        self.assertNotIn("Traceback", ran.stderr)
        self.assertEqual((ran.returncode, ran.stdout.split(" did not answer:")[0]), (2, "gateway: the gateway at http://127.0.0.1:9"))

    def posts(self):
        return [url for method, url, *_ in self.apis.calls if method == "POST"]

    def test_a_held_call_waits_for_the_owners_passkey_and_goes_on_once_approved(self):
        self.apis.gateway_holds = True
        self.apis.owner_answers = ["pending", "approved"]
        with mock.patch.dict(os.environ, {"BOT_APPROVAL_WAIT": "30"}):
            out = self.data("labs-ideas", "--seed", "咖啡豆")
        self.assertIn(f"gateway: waiting up to 30s for the owner to approve $0.10: {GATEWAY_URL}/approve/t_abc", out)
        self.assertEqual(self.posts(), [f"{GATEWAY_URL}/v1/dataforseo/keyword-ideas"] * 2)
        self.assertEqual(len(self.records("keyword_ideas")), 1)

    def test_a_denied_call_stops_with_the_owners_answer_and_is_not_asked_again(self):
        self.apis.gateway_holds = True
        self.apis.owner_answers = ["denied"]
        with mock.patch.dict(os.environ, {"BOT_APPROVAL_WAIT": "30"}):
            out = self.data("labs-ideas", "--seed", "咖啡豆", code=1)
        self.assertIn("The user denied this exact request (ticket t_abc)", out)
        self.assertEqual(len(self.posts()), 2)

    def test_a_call_still_held_after_the_wait_falls_back_to_the_link_and_a_sentinel(self):
        self.apis.gateway_holds = True
        with mock.patch.dict(os.environ, {"BOT_APPROVAL_WAIT": "0.05"}):
            out = self.data("labs-ideas", "--seed", "咖啡豆", code=1)
        self.assertIn("gateway.py decided t_abc", out)
        self.assertEqual(len(self.posts()), 1)

    def test_a_run_never_waits_because_its_owner_is_not_there(self):
        self.apis.gateway_holds = True
        self.apis.owner_answers = ["approved"]
        with mock.patch.dict(os.environ, {"BOT_APPROVAL_WAIT": "30", "BOT_RUN_TOKEN": "sr_run"}):
            out = self.data("labs-ideas", "--seed", "咖啡豆", code=1)
        self.assertNotIn("waiting up to", out)
        self.assertFalse([url for _, url, *_ in self.apis.calls if "/v1/tickets/" in url])

    def test_doctor_checks_the_gateway_and_warns_about_credentials_left_on_the_machine(self):
        out = self.data("doctor")
        self.assertIn(f"gateway     ok       {GATEWAY_URL} as laptop; today $0.42 spent; each paid call waits for the user's passkey", out)
        self.assertIn("dataforseo  ok       through the gateway, balance $49.50", out)
        self.assertNotIn("warning", out)
        self.apis.gateway_grant = {"id": "g_1", "status": "active", "cap_usd": 5.0, "spent_usd": 1.25}
        self.assertIn("this run may spend $3.75 more without asking", self.data("doctor"))
        with open(self.env_file, "a") as f:
            f.write("DATAFORSEO_LOGIN=me@example.com\nDATAFORSEO_PASSWORD=dfs-secret\n")
        self.assertIn("dataforseo  warning  DATAFORSEO_LOGIN and DATAFORSEO_PASSWORD are still set", self.data("doctor"))


class GoogleThroughGateway(Gateway):
    """With a gateway, Search Console and Google Ads go through it too, and this machine holds no Google secret."""

    def google_urls(self):
        return [url for _, url, *_ in self.apis.calls if "googleapis.com" in url]

    def test_search_console_and_keyword_planner_calls_go_only_to_the_gateway(self):
        self.data("gsc", "--dimensions", "query")
        self.data("inspect", "--url", "https://coffee.example/blog/a")
        self.data("ads-metrics", "--keyword", "咖啡豆")
        self.assertEqual(self.google_urls(), [])
        operations = [op for op, _ in self.apis.gateway_google]
        self.assertEqual(sorted(set(operations)), ["ads-historical-metrics", "ads-search", "gsc-inspect", "gsc-query", "gsc-sites"])
        self.assertEqual(self.records("query")[0]["calls"][0]["response"]["rows"][0]["keys"], ["咖啡豆推薦"])
        query = next(task for op, task in self.apis.gateway_google if op == "gsc-query")
        self.assertEqual((query["site_url"], query["body"]["dimensions"]), ("sc-domain:coffee.example", ["query"]))
        metrics = next(task for op, task in self.apis.gateway_google if op == "ads-historical-metrics")
        self.assertEqual((metrics["customer_id"], metrics["body"]["keywords"]), ("1234567890", ["咖啡豆"]))

    def test_googles_own_refusal_comes_back_through_the_gateway(self):
        self.apis.ads_test_access_only = True
        out = self.data("ads-metrics", "--keyword", "咖啡豆", code=1)
        self.assertIn("CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION", out)

    def test_doctor_reports_google_through_the_gateway_and_warns_about_google_secrets_left_here(self):
        out = self.data("doctor")
        self.assertIn("google_ads  ok       customer 1234567890, keyword planning allowed, through the gateway", out)
        self.assertIn("gsc         ok       1 properties: sc-domain:coffee.example, through the gateway", out)
        self.assertNotIn("warning", out)
        with open(self.env_file, "a") as f:
            f.write("SEO_GOOGLE_CLIENT_ID=cid\nSEO_GOOGLE_CLIENT_SECRET=google-secret\nSEO_GOOGLE_REFRESH_TOKEN=refresh\n")
        self.assertIn("google      warning  SEO_GOOGLE_CLIENT_ID, SEO_GOOGLE_CLIENT_SECRET, SEO_GOOGLE_REFRESH_TOKEN are still set", self.data("doctor"))
        self.assertEqual(self.google_urls(), [])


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

    def test_a_spent_budget_asks_the_user_only_when_one_is_there(self):
        self.data("budget", "start", "0.01", "--for", "coffee research")
        self.assertIn("ask the user, then start a larger one", self.data("labs-ideas", "--seed", "咖啡豆", code=1))
        with mock.patch.dict(os.environ, {"GUARD_SPEND_ESTIMATE": "1", "GUARD_SPEND_AUTONOMOUS": "1"}):
            out = self.data("labs-ideas", "--seed", "咖啡豆", code=1)
        self.assertIn("seo_data.py budget close", out)
        self.assertIn("without asking the user", out)
        self.assertNotIn("ask the user, then", out)
        self.data("budget", "close")
        with mock.patch.dict(os.environ, {"GUARD_SPEND_ESTIMATE": "1", "GUARD_SPEND_AUTONOMOUS": "1"}):
            self.assertIn("no budget open", self.data("labs-ideas", "--seed", "咖啡豆"))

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


class SeedLists(SeoTestCase):
    def setUp(self):
        super().setUp()
        self.init()
        (self.site / "seeds.txt").write_text("咖啡豆\tsite.md: we roast beans\n\n手沖咖啡\tsite.md: pour-over kits\n咖啡豆\tduplicate\n")

    def idea_requests(self):
        return [c["request"] for r in self.records("keyword_ideas") for c in r["calls"]]

    def test_a_seeds_file_drops_the_notes_blanks_and_repeats(self):
        self.data("labs-ideas", "--seeds-file", "seeds.txt", "--seed", "咖啡機")
        self.assertEqual(self.records("keyword_ideas")[0]["calls"][0]["request"]["keywords"], ["咖啡機", "咖啡豆", "手沖咖啡"])
        self.assertIn("no such seeds file", self.data("autocomplete", "--seeds-file", "missing.txt", code=1))

    def test_ads_ideas_asks_for_the_site_and_each_seed_in_one_free_command(self):
        out = self.data("ads-ideas", "--site", "coffee.example", "--seeds-file", "seeds.txt", "--per-seed")
        self.assertIn("3 calls, $0.0000", out)
        seeds = [r.get("keywordSeed", {}).get("keywords") or r["siteSeed"]["site"] for r in self.idea_requests()]
        self.assertEqual(sorted(map(str, seeds)), sorted(["coffee.example", "['咖啡豆']", "['手沖咖啡']"]))
        self.assertEqual(len(self.records("keyword_ideas")), 1)
        self.assertFalse(self.approvals)

    def test_without_per_seed_the_seeds_share_one_request(self):
        self.data("ads-ideas", "--seeds-file", "seeds.txt")
        self.assertEqual([r["keywordSeed"]["keywords"] for r in self.idea_requests()], [["咖啡豆", "手沖咖啡"]])

    def test_a_page_seed_refuses_what_google_ads_would_drop_before_any_call(self):
        (self.site / "many.txt").write_text("".join(f"seed {i}\n" for i in range(21)))
        self.assertIn("at most 20 seeds", self.data("ads-ideas", "--url", "https://coffee.example/", "--seeds-file", "many.txt", code=1))
        self.assertIn("does not combine with --url", self.data("ads-ideas", "--url", "https://coffee.example/", "--seed", "咖啡豆",
                                                                "--per-seed", code=1))
        self.assertFalse(self.apis.calls)

    def test_autocomplete_tries_letters_only_for_the_seeds_named(self):
        self.data("autocomplete", "--seeds-file", "seeds.txt", "--letters-for", "咖啡豆")
        queries = {c["request"]["q"] for c in self.records("autocomplete")[0]["calls"]}
        self.assertIn("咖啡豆 a", queries)
        self.assertIn("手沖咖啡 推薦", queries)
        self.assertNotIn("手沖咖啡 a", queries)

    def test_the_spend_gate_prices_seed_lists_free_before_any_call(self):
        with mock.patch("seodata.commands.spend.require", new=REAL_REQUIRE), mock.patch.dict(os.environ, {"GUARD_SPEND_ESTIMATE": "1"}):
            for command in (["ads-ideas", "--site", "coffee.example", "--seeds-file", "seeds.txt", "--per-seed"],
                            ["autocomplete", "--seeds-file", "seeds.txt", "--letters-for", "咖啡豆"]):
                self.assertEqual(json.loads(self.data(*command).strip().splitlines()[-1])["usd"], 0)
        self.assertFalse(self.apis.calls)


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
