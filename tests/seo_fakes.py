"""Fake Google, DataForSEO, and autocomplete APIs, and a test case that runs the SEO skills in a throwaway project."""
import contextlib
import csv
import io
import json
import os
import pathlib
import sys
import tempfile
import unittest
import urllib.parse
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[1]
SEO = ROOT / "skills" / "seo"
SEO_DATA_SCRIPTS = SEO / "seo-data" / "scripts"
KWR_SCRIPTS = SEO / "keyword-research" / "scripts"
SITE_SCRIPTS = SEO / "seo-site" / "scripts"
TECH_SCRIPTS = SEO / "seo-tech-check" / "scripts"
MONITOR_SCRIPTS = SEO / "seo-monitor" / "scripts"
BRIEF_SCRIPTS = SEO / "seo-brief" / "scripts"
WRITE_SCRIPTS = SEO / "seo-write" / "scripts"
REVIEW_SCRIPTS = SEO / "seo-review" / "scripts"
PAGE_SCRIPTS = SEO / "seo-page" / "scripts"
for path in (SEO_DATA_SCRIPTS, KWR_SCRIPTS, SITE_SCRIPTS, TECH_SCRIPTS, MONITOR_SCRIPTS, BRIEF_SCRIPTS, WRITE_SCRIPTS, REVIEW_SCRIPTS,
             PAGE_SCRIPTS):
    sys.path.insert(0, str(path))

import brief  # noqa: E402
import kwr  # noqa: E402
import seo_data  # noqa: E402
import seo_site  # noqa: E402
import monitor  # noqa: E402
import publish  # noqa: E402
import review  # noqa: E402
import tech  # noqa: E402
import write  # noqa: E402
from seodata import config, google_auth  # noqa: E402
from seodata.http import ApiError  # noqa: E402
from seodata.project import Project  # noqa: E402
from seodata.sources import GATEWAY_OPERATIONS as GATEWAY_PATHS  # noqa: E402

REAL_RESERVE = Project.reserve
GATEWAY_URL = "https://gw.test"
GATEWAY_TOKEN = "sg_test-token"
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
ADS_IDEAS = {
    "咖啡豆": [("咖啡豆", 5400), ("咖啡豆推薦", 2900), ("咖啡豆 保存", 880)],
    "手沖咖啡": [("手沖咖啡", 8100), ("手沖咖啡 器具", 1300)],
    "coffee.example": [("咖啡豆 訂閱", 390), ("咖啡機", 12100)],
}
IDEA_HISTORY = {"咖啡豆保存": 880, "手沖咖啡器具": 1300, "咖啡豆訂閱": 390, "咖啡機": 12100}
SKILL_ENV = ("DATAFORSEO_LOGIN=login\nDATAFORSEO_PASSWORD='dfs-secret'\n"
             "SEO_GOOGLE_CLIENT_ID=cid\nSEO_GOOGLE_CLIENT_SECRET=google-secret\nSEO_GOOGLE_REFRESH_TOKEN=refresh\n"
             "SEO_GOOGLE_ADS_CUSTOMER_ID=1234567890\nOTHER_SKILL_KEY=kept\n")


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


def gsc_rows(body):
    """Search Console rows by dimension, for the coffee.example property."""
    dims = body["dimensions"]
    if dims == ["query"]:
        return [{"keys": ["咖啡豆推薦"], "clicks": 10, "impressions": 900, "ctr": 0.0111, "position": 8.43}]
    if dims == ["query", "page"]:
        return [{"keys": ["咖啡豆推薦", "https://coffee.example/blog/a"], "clicks": 8, "impressions": 700},
                {"keys": ["咖啡豆推薦", "https://coffee.example/shop"], "clicks": 2, "impressions": 200}]
    if dims == ["page"]:
        return [{"keys": ["https://coffee.example/blog/a"], "clicks": 8, "impressions": 700, "ctr": 0.0114, "position": 8.1},
                {"keys": ["https://coffee.example/shop"], "clicks": 2, "impressions": 200, "ctr": 0.01, "position": 15.2}]
    return []


class FakeApis:
    def __init__(self):
        self.calls = []
        self.unverified = False
        self.empty_serp_answers = 0
        self.ads_test_access_only = False
        self.unknown_pages = set()
        self.gsc_rows = gsc_rows
        self.pages = {}
        self.gateway_holds = False
        self.gateway_grant = None
        self.owner_answers = []
        self.owner_denied = False
        self.run_headers = []
        self.gateway_google = []
        self.session_headers = []

    def __call__(self, method, url, headers=None, json_body=None, form=None, **_):
        self.calls.append((method, url, headers, json_body, form))
        if url == google_auth.TOKEN_URL:
            return {"access_token": "access", "expires_in": 3600}
        if url.startswith(GATEWAY_URL):
            return self.gateway(method, url, headers, json_body)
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
            return {"rows": self.gsc_rows(json_body)}
        if url.endswith("urlInspection/index:inspect"):
            return {"inspectionResult": {"indexStatusResult": {
                "verdict": "PASS", "coverageState": "Submitted and indexed", "indexingState": "INDEXING_ALLOWED",
                "lastCrawlTime": "2026-11-20T10:00:00Z", "googleCanonical": json_body["inspectionUrl"],
                "userCanonical": json_body["inspectionUrl"]}}}
        raise AssertionError(f"unexpected call {method} {url}")

    def send_gateway(self, method, url, headers, body, timeout):
        """seodata.gateway's transport: (status, JSON body), the way the gateway answers."""
        self.calls.append((method, url, headers, body, None))
        assert headers["Authorization"] == f"Bearer {GATEWAY_TOKEN}", headers
        assert headers["User-Agent"] == "gateway-client", "Cloudflare answers 1010 to Python's default user agent"
        self.run_headers.append(headers.get("X-Bot-Run"))
        self.session_headers.append((headers.get("X-Bot-Agent"), headers.get("X-Bot-Session")))
        path = url[len(GATEWAY_URL):]
        if path == "/v1/status":
            return 200, {"token": "laptop", "day": "2026-11-30", "spent_usd": 0.42, "grant": self.gateway_grant}
        if path.startswith("/v1/google/"):
            return self.google_through_gateway(path.removeprefix("/v1/google/"), body or {})
        if path == "/v1/tickets/t_abc":
            answer = self.owner_answers.pop(0) if self.owner_answers else "pending"
            self.gateway_holds = answer == "pending"
            self.owner_denied = answer == "denied"
            return 200, {"status": answer}
        operation = path.removeprefix("/v1/dataforseo/")
        if self.owner_denied and method == "POST":
            return 403, {"error": "denied", "ticket": "t_abc", "message": "The user denied this exact request (ticket t_abc). Do not retry it."}
        if self.gateway_holds and method == "POST":
            return 402, {"error": "approval_required", "ticket": "t_abc", "price_usd": 0.096, "approve_url": f"{GATEWAY_URL}/approve/t_abc",
                         "grant": self.gateway_grant,
                         "message": f"Needs the user's approval. Approve this one call ($0.10) with the user's passkey at "
                                    f"{GATEWAY_URL}/approve/t_abc; then rerun the same request."}
        upstream = {name: path for path, name in GATEWAY_PATHS.items()}
        upstream.update({"user-data": "appendix/user_data", "google-ads-languages": "keywords_data/google_ads/languages"})
        return 200, self.dataforseo(upstream[operation], body or {})

    def google_through_gateway(self, operation, task):
        """What the gateway answers for a Google operation: Google's own answer, or its error with Google's status."""
        ads = f"https://googleads.googleapis.com/v26/customers/{str(task.get('customer_id', '')).replace('-', '')}"
        site = urllib.parse.quote(str(task.get("site_url", "")), safe="")
        method, url, body = {
            "gsc-sites": ("GET", "https://www.googleapis.com/webmasters/v3/sites", None),
            "gsc-query": ("POST", f"https://www.googleapis.com/webmasters/v3/sites/{site}/searchAnalytics/query", task.get("body")),
            "gsc-inspect": ("POST", "https://searchconsole.googleapis.com/v1/urlInspection/index:inspect", task),
            "ads-customers": ("GET", "https://googleads.googleapis.com/v26/customers:listAccessibleCustomers", None),
            "ads-search": ("POST", f"{ads}/googleAds:search", {"query": task.get("query")}),
            "ads-keyword-ideas": ("POST", f"{ads}:generateKeywordIdeas", task.get("body")),
            "ads-historical-metrics": ("POST", f"{ads}:generateKeywordHistoricalMetrics", task.get("body")),
        }[operation]
        self.gateway_google.append((operation, task))
        try:
            return 200, self._google(method, url, body)
        except ApiError as e:
            status, _, answer = str(e).partition(" -> HTTP ")[2].partition(": ")
            return int(status), json.loads(answer)

    def _google(self, method, url, body):
        before = len(self.calls)
        answer = self(method, url, json_body=body)
        del self.calls[before:]
        return answer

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
        if path.endswith("ranked_keywords/live"):
            ranked = {"a.tw": [("咖啡豆", 2), ("咖啡豆推薦", 1)], "b.tw": [("咖啡豆推薦", 3), ("手沖咖啡", 7)]}[task["target"]]
            return dfs([{"items": [{"keyword_data": labs_item(k, 1000, 20, "commercial"),
                                    "ranked_serp_element": {"serp_item": {"rank_group": rank}}} for k, rank in ranked]}], cost=0.072)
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
        if url.endswith(":generateKeywordIdeas"):
            seeds = (body.get("keywordSeed") or {}).get("keywords") or [(body.get("siteSeed") or {}).get("site")]
            ideas = dict.fromkeys(idea for seed in seeds for idea in ADS_IDEAS.get(seed, []))
            return {"results": [{"text": text, "keywordIdeaMetrics": {"avgMonthlySearches": str(volume), "competition": "MEDIUM"}}
                                for text, volume in ideas]}
        if url.endswith(":generateKeywordHistoricalMetrics"):
            if body["keywords"] == ["seo"]:
                return {"results": [{"text": "seo", "keywordMetrics": {"avgMonthlySearches": "1000"}}]}
            assert body["language"] == "languageConstants/1018" and body["geoTargetConstants"] == ["geoTargetConstants/2158"], body
            results = []
            if "咖啡豆" in body["keywords"]:
                results.append({"text": "咖啡豆", "keywordMetrics": ads_metrics(5400, BEANS_MONTHLY)})
            if "咖啡豆推薦" in body["keywords"]:
                results.append({"text": "咖啡豆 推薦", "closeVariants": ["咖啡豆推薦"], "keywordMetrics": {"competition": "LOW"}})
            results += [{"text": k, "keywordMetrics": ads_metrics(IDEA_HISTORY[k], [IDEA_HISTORY[k]] * 12)}
                        for k in body["keywords"] if k in IDEA_HISTORY]
            return {"results": results}
        raise AssertionError(f"unexpected Google Ads call {url}")


class SeoTestCase(unittest.TestCase):
    """A throwaway site project as the working directory, the skill's credentials in a temp .env, and fake APIs."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = pathlib.Path(self.tmp.name).resolve()
        self.site = self.dir / "site"
        self.site.mkdir()
        self.env_file = self.dir / "skill.env"
        self.env_file.write_text(SKILL_ENV)
        self.apis = FakeApis()
        self.reserved = []
        isolated = {var: "" for var in config.ENV_FIELDS}
        unset = {var: "" for var in ("BOT_GATEWAY_URL", "BOT_TOKEN", "BOT_RUN_TOKEN", "AUTORUN_RUN", "CLAUDE_CODE_SESSION_ID",
                                     "CODEX_THREAD_ID", "GEMINI_SESSION_ID")}
        patches = [mock.patch.dict(os.environ, {**isolated, **unset, "SEO_ENV_FILE": str(self.env_file),
                                                "GUARD_HOME": str(self.dir / "guard"), "GATEWAY_HOME": str(self.dir / "gateway"),
                                                "BOT_APPROVAL_WAIT": "0"}),
                   mock.patch("seodata.http.request", new=self.apis),
                   mock.patch("seodata.gateway._send", new=self.apis.send_gateway),
                   mock.patch.object(Project, "reserve", new=lambda project, usd: (self.reserved.append(usd), REAL_RESERVE(project, usd))[1]),
                   mock.patch("seodata.commands.time.sleep")]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)
        cwd = os.getcwd()
        os.chdir(self.site)
        self.addCleanup(os.chdir, cwd)

    def tearDown(self):
        self.tmp.cleanup()

    def _run(self, main, args, code):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            try:
                result = main([str(a) for a in args])
            except SystemExit as e:
                result = e.code if isinstance(e.code, int) else 1
                if not isinstance(e.code, int):
                    print(e.code, file=sys.stderr)
        self.assertEqual(result, code, f"stdout:\n{out.getvalue()}\nstderr:\n{err.getvalue()}")
        return out.getvalue() + err.getvalue()

    def data(self, *args, code=0):
        return self._run(seo_data.main, args, code)

    def kwr(self, *args, code=0):
        return self._run(kwr.main, args, code)

    def site_cmd(self, *args, code=0):
        return self._run(seo_site.main, args, code)

    def tech(self, *args, code=0):
        return self._run(tech.main, args, code)

    def monitor(self, *args, code=0):
        return self._run(monitor.main, args, code)

    def brief(self, *args, code=0):
        return self._run(brief.main, args, code)

    def write(self, *args, code=0):
        return self._run(write.main, args, code)

    def review(self, *args, code=0):
        return self._run(review.main, args, code)

    def publish(self, *args, code=0):
        return self._run(publish.main, args, code)

    def written_page(self):
        page = self.approved_page()
        (self.site / "page.mdx").write_text("# 咖啡豆\n")
        self.write("mark", "beans-guide", "--source", "page.mdx", "--preview", "http://localhost:4321/beans-guide")
        return page

    def reviewed(self, page, verdict):
        self.review("prompt", "beans-guide")
        report = page / "review.md"
        self.fill(report)
        text = report.read_text().replace("Verdict: filled", f"Verdict: {verdict}")
        report.write_text(text.replace("| filled | filled |", "| 7 | filled |"))

    def approved_page(self, slug="beans-guide", keyword="咖啡豆"):
        self.brief("new", slug, "--keyword", keyword)
        page = self.seo / "pages" / slug
        self.fill(page / "brief.md")
        self.fill(page / "serp.md")
        self.brief("approve", slug)
        return page

    def fill(self, path):
        """Replace every template placeholder in a markdown file, as a writer filling it would."""
        import re
        text = path.read_text()
        bare = re.sub(r"<!--.*?-->", "", text, flags=re.S)
        for placeholder in set(re.findall(r"<[^<>\n]*[A-Za-z][^<>\n]*>", bare)):
            text = text.replace(placeholder, "filled")
        path.write_text(text)

    def init(self):
        self.data("init", "--site", "https://www.coffee.example")

    @property
    def seo(self):
        return self.site / ".seo"

    def records(self, operation=None):
        found = [json.loads(p.read_text()) for p in sorted((self.seo / "raw").glob("*.json"))]
        return [r for r in found if operation is None or r["operation"] == operation]

    def csv_rows(self, path, key):
        return {r[key]: r for r in csv.DictReader(io.StringIO(path.read_text()))}
