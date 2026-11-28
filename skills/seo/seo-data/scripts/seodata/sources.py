from __future__ import annotations

import base64
import json
import os
import time
import urllib.parse

from . import http
from .http import ApiError

DATAFORSEO_BASE = "https://api.dataforseo.com/v3"
DATAFORSEO_OK = 20000
GOOGLE_ADS_VERSION = os.environ.get("SEO_GOOGLE_ADS_VERSION", "v26")
GOOGLE_ADS_BASE = f"https://googleads.googleapis.com/{GOOGLE_ADS_VERSION}"
SEARCH_CONSOLE_BASE = "https://www.googleapis.com/webmasters/v3"
URL_INSPECTION_URL = "https://searchconsole.googleapis.com/v1/urlInspection/index:inspect"
GOOGLE_SUGGEST_URL = "https://suggestqueries.google.com/complete/search"


class DataForSEO:
    def __init__(self, login, password):
        token = base64.b64encode(f"{login}:{password}".encode()).decode()
        self._headers = {"Authorization": f"Basic {token}"}

    def post(self, path, task, attempts=3):
        for attempt in range(attempts):
            resp = http.request("POST", f"{DATAFORSEO_BASE}/{path}", headers=self._headers, json_body=[task])
            self._raise_on_error(path, resp)
            if resp.get("tasks"):
                return resp
            time.sleep(2 ** attempt)
        raise ApiError(f"DataForSEO {path}: answered Ok with no task {attempts} times; retry later")

    def balance(self):
        resp = http.request("GET", f"{DATAFORSEO_BASE}/appendix/user_data", headers=self._headers)
        self._raise_on_error("appendix/user_data", resp)
        result = resp["tasks"][0]["result"][0]
        return result.get("money", {}).get("balance")

    def check_access(self):
        # user_data answers even for unverified accounts; this free endpoint does not.
        path = "keywords_data/google_ads/languages"
        self._raise_on_error(path, http.request("GET", f"{DATAFORSEO_BASE}/{path}", headers=self._headers))

    @staticmethod
    def _raise_on_error(path, resp):
        if resp.get("status_code") != DATAFORSEO_OK:
            raise ApiError(f"DataForSEO {path}: {resp.get('status_code')} {resp.get('status_message')}")
        for task in resp.get("tasks") or []:
            if task.get("status_code") != DATAFORSEO_OK:
                raise ApiError(f"DataForSEO {path}: task {task.get('status_code')} {task.get('status_message')}")


class GoogleAds:
    def __init__(self, token_provider, customer_id, login_customer_id=None):
        self._token = token_provider
        self.customer_id = customer_id.replace("-", "")
        self._login_customer_id = (login_customer_id or "").replace("-", "") or None

    def _headers(self):
        headers = {"Authorization": f"Bearer {self._token()}"}
        if self._login_customer_id:
            headers["login-customer-id"] = self._login_customer_id
        return headers

    def _post(self, method, body):
        try:
            return http.request("POST", f"{GOOGLE_ADS_BASE}/customers/{self.customer_id}{method}", headers=self._headers(), json_body=body)
        except ApiError as e:
            if "HTTP 404" in str(e):
                raise ApiError(f"{e}\nGoogle Ads API {GOOGLE_ADS_VERSION} may be sunset: set SEO_GOOGLE_ADS_VERSION to the current version") from None
            reasons = _google_ads_reasons(str(e))
            raise ApiError(f"Google Ads {method.lstrip(':/')}: {reasons}" if reasons else str(e)) from None

    def accessible_customers(self):
        return http.request("GET", f"{GOOGLE_ADS_BASE}/customers:listAccessibleCustomers", headers=self._headers()).get("resourceNames", [])

    def search(self, query):
        return self._post("/googleAds:search", {"query": query}).get("results", [])

    def keyword_ideas(self, body):
        return self._post(":generateKeywordIdeas", body)

    def historical_metrics(self, body):
        return self._post(":generateKeywordHistoricalMetrics", body)


def _google_ads_reasons(error_text):
    try:
        body = json.loads(error_text.split(" -> HTTP ", 1)[1].split(": ", 1)[1])
    except (IndexError, ValueError):
        return None
    reasons = []
    for detail in body.get("error", {}).get("details", []):
        for err in detail.get("errors", []):
            code = next(iter((err.get("errorCode") or {}).values()), "")
            reasons.append(f"{code}: {err.get('message', '')}".strip(": "))
    return "; ".join(reasons) or None


class SearchConsole:
    def __init__(self, token_provider):
        self._token = token_provider

    def _headers(self):
        return {"Authorization": f"Bearer {self._token()}"}

    def sites(self):
        resp = http.request("GET", f"{SEARCH_CONSOLE_BASE}/sites", headers=self._headers())
        return [s["siteUrl"] for s in resp.get("siteEntry", []) if s.get("permissionLevel") != "siteUnverifiedUser"]

    def inspect(self, body):
        return http.request("POST", URL_INSPECTION_URL, headers=self._headers(), json_body=body)

    def query(self, site_url, body):
        site = urllib.parse.quote(site_url, safe="")
        return http.request("POST", f"{SEARCH_CONSOLE_BASE}/sites/{site}/searchAnalytics/query", headers=self._headers(), json_body=body)


def google_suggest(query, language, country=None):
    """Google's public autocomplete for one query: [query, [suggestions], ...]. Free and keyless, but undocumented."""
    params = {"client": "firefox", "q": query, "hl": language, "ie": "utf-8", "oe": "utf-8", **({"gl": country} if country else {})}
    return http.request("GET", f"{GOOGLE_SUGGEST_URL}?{urllib.parse.urlencode(params)}", headers={"User-Agent": "Mozilla/5.0"})
