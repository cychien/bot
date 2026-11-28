from __future__ import annotations

import concurrent.futures
import datetime as dt
import getpass
import json
import math
import re
import sys
import time
from pathlib import Path
from urllib.parse import urlsplit

from . import build, config, google_auth, spend
from .http import ApiError
from .sources import DataForSEO, GoogleAds, SearchConsole, google_suggest
from .store import RUNS_DIR, Run, now_iso

LABS_TASK_USD = 0.012
LABS_ITEM_USD = 0.00012
ADS_VOLUME_TASK_USD = 0.09
SERP_PAGE_USD = 0.002
LABS_SEEDS_PER_CALL = 200
DFS_KEYWORDS_PER_TASK = 1000
DFS_KEYWORD_MAX_CHARS = 80
DFS_KEYWORD_MAX_WORDS = 10
ADS_SEEDS_PER_CALL = 20
ADS_KEYWORDS_PER_CALL = 1000
GSC_ROWS_PER_PAGE = 25000
GSC_LAG_DAYS = 3
SERP_WORKERS = 8
SETUP_DOC = "references/setup.md"
LIMITS = {"labs-ideas": 700, "labs-suggestions": 200, "labs-related": 300, "labs-ranked": 500, "labs-competitors": 20,
          "labs-page-keywords": 100, "ads-ideas": 1000}
PAGE_ATTEMPTS = 3
AUTOCOMPLETE_PAUSE_SECONDS = 0.2
AUTOCOMPLETE_SUFFIXES = {
    "zh": ["推薦", "比較", "價格", "評價", "哪裡買", "怎麼", "教學", "是什麼", "ptt", "dcard"],
    "en": ["best", "vs", "price", "review", "alternative", "how to", "for", "near me"],
}
AUTOCOMPLETE_PREFIXES = {"zh": ["如何", "哪個", "最好的"], "en": ["best", "how to", "what is"]}
COUNTRY_BY_LOCATION = {2158: "tw", 2344: "hk", 2840: "us", 2392: "jp", 2826: "gb", 2124: "ca", 2036: "au", 2702: "sg", 2458: "my"}


def _chunks(items, size):
    return [items[i:i + size] for i in range(0, len(items), size)]


def _dataforseo():
    creds = config.dataforseo_credentials(config.load())
    if not creds:
        raise SystemExit(f"DataForSEO is not connected; the user must run `kwr.py connect dataforseo` ({SETUP_DOC})")
    return DataForSEO(*creds)


def _google_tokens():
    google = config.google_credentials(config.load())
    if not google:
        raise SystemExit(f"Google is not connected; the user must run `kwr.py connect google` ({SETUP_DOC})")
    return google_auth.TokenProvider(google)


def _google_ads():
    account = config.google_ads_account(config.load())
    if not account:
        raise SystemExit(f"no Google Ads customer id; the user must run `kwr.py connect google --customer-id ...` ({SETUP_DOC})")
    return GoogleAds(_google_tokens(), account["customer_id"], account.get("login_customer_id"))


def _report(run, path, record_calls):
    record = json.loads(path.read_text())
    keywords = {build.norm(o.keyword) for o in build.observations(record)}
    cost = sum(c.get("cost_usd", 0.0) for c in record_calls)
    print(f"saved {path}: {len(keywords)} keywords, ${cost:.4f}; run spent ${run.spent():.3f} of ${float(run.brief['budget_usd']):.2f}")


def _fetch_all(run, source, operation, jobs, workers=1, meta=None):
    calls, failures = [], []
    with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, min(workers, len(jobs)))) as pool:
        futures = {pool.submit(fn): label for label, fn in jobs}
        for future in concurrent.futures.as_completed(futures):
            try:
                calls.append(future.result())
            except ApiError as e:
                failures.append(f"{futures[future]}: {e}")
    if calls:
        calls.sort(key=lambda c: json.dumps(c["request"], ensure_ascii=False, sort_keys=True))
        _report(run, run.save_record(source, operation, calls, meta), calls)
    if failures:
        raise SystemExit("failed calls (successful ones were saved):\n" + "\n".join(failures))


def _dataforseo_calls(run, operation, path, tasks, estimate_each, workers=1):
    total = estimate_each * len(tasks)
    run.reserve(total)
    spend.require(total, "DataForSEO", f"{operation}, {len(tasks)} call{'' if len(tasks) == 1 else 's'}",
                  scope=str(run.root.resolve()), budget_usd=float(run.brief["budget_usd"]))
    dfs = _dataforseo()

    def call(task):
        response = dfs.post(path, task)
        return {"endpoint": path, "request": task, "response": response, "cost_usd": float(response.get("cost") or 0)}

    jobs = [(json.dumps(task, ensure_ascii=False)[:120], lambda t=task: call(t)) for task in tasks]
    _fetch_all(run, "dataforseo", operation, jobs, workers)


def _market(run):
    brief = run.brief
    return {"location_code": int(brief["location_code"]), "language_code": brief["language_code"]}


def _google_language_code(run):
    # Google Ads, and DataForSEO's Google Ads endpoints, spell zh-TW as zh_TW; Labs and SERP use zh-TW.
    return run.brief["language_code"].replace("-", "_")


def _valid_for_volume(keywords):
    valid = [k for k in keywords if len(k) <= DFS_KEYWORD_MAX_CHARS and len(k.split()) <= DFS_KEYWORD_MAX_WORDS]
    skipped = sorted(set(keywords) - set(valid))
    if skipped:
        print(f"skipped {len(skipped)} keywords over {DFS_KEYWORD_MAX_CHARS} characters or {DFS_KEYWORD_MAX_WORDS} words", file=sys.stderr)
    return valid


def _selected_keywords(run, args):
    if args.keyword:
        return list(dict.fromkeys(build.norm(k) for k in args.keyword))
    keywords = build.kept_keywords(run, getattr(args, "top", None))
    if not keywords:
        raise SystemExit(f"no keyword has relevance >= {build.MIN_RELEVANCE_KEPT} in judgments.csv; judge relevance first")
    return keywords


def _seeds(run, args):
    seeds = args.seed or run.brief.get("seeds") or []
    if not seeds:
        raise SystemExit("no seeds: pass --seed or set them with `kwr.py init --seed`")
    return list(dict.fromkeys(seeds))


def _connect_dataforseo(cfg, login):
    path = config.env_file()
    if sys.stdin.isatty():
        login = login or input("DataForSEO API login: ").strip()
        cfg["dataforseo"] = {"login": login, "password": getpass.getpass("DataForSEO API password: ")}
    elif not config.dataforseo_credentials(cfg):
        cfg["dataforseo"] = {"login": login or cfg.get("dataforseo", {}).get("login", ""),
                             "password": cfg.get("dataforseo", {}).get("password", "")}
        config.save(cfg)
        opener = f"`open -t {path}`" if sys.platform == "darwin" else "an editor"
        raise SystemExit(f"No terminal to prompt in. Fill DATAFORSEO_LOGIN and DATAFORSEO_PASSWORD in {path} "
                         f"(only you can read it; {opener} opens it), then rerun `kwr.py connect dataforseo` to verify.")
    dfs = DataForSEO(*config.dataforseo_credentials(cfg))
    balance = dfs.balance()
    config.save(cfg)
    dfs.check_access()
    print(f"DataForSEO connected, balance ${balance:.2f}. Saved to {path}")


def _client_secret_file(arg):
    if arg and arg.lstrip().startswith("{"):
        raise SystemExit("--client-secret takes the path of the downloaded JSON file, not its contents. "
                         "The pasted secret is now exposed: reset it in Google Cloud, download the new JSON, and pass its path.")
    if arg:
        path = Path(arg).expanduser()
        if not path.is_file():
            raise SystemExit(f"{path}: no such file; pass the OAuth client JSON downloaded from Google Cloud")
        return path
    downloads = sorted(Path.home().glob("Downloads/client_secret_*.json"), key=lambda p: p.stat().st_mtime)
    if not downloads:
        raise SystemExit("no client_secret_*.json in ~/Downloads; download the OAuth client JSON or pass --client-secret <path>")
    print(f"using {downloads[-1]}", file=sys.stderr)
    return downloads[-1]


def cmd_connect(args):
    cfg = config.load()
    if args.service == "dataforseo":
        _connect_dataforseo(cfg, args.login)
        return
    secret = json.loads(_client_secret_file(args.client_secret).read_text())
    client = secret.get("installed") or secret.get("web") or secret
    token = google_auth.authorize(client["client_id"], client["client_secret"])
    cfg["google"] = {"client_id": client["client_id"], "client_secret": client["client_secret"],
                     "refresh_token": token["refresh_token"], "scopes": list(google_auth.SCOPES)}
    if args.customer_id:
        cfg["google_ads"] = {"customer_id": args.customer_id.replace("-", ""),
                             "login_customer_id": (args.login_customer_id or "").replace("-", "") or None}
    config.save(cfg)
    print(f"Google connected. Saved to {config.env_file()}")
    _doctor()


def cmd_doctor(args):
    if not _doctor():
        raise SystemExit(1)


def _doctor():
    cfg = config.load()
    print(f"credentials {config.env_file()}{'' if config.env_file().is_file() else ' (not created yet; see .env.example)'}")
    required_ok = True
    if config.dataforseo_credentials(cfg):
        try:
            dfs = _dataforseo()
            dfs.check_access()
            print(f"dataforseo  ok       balance ${dfs.balance():.2f}")
        except ApiError as e:
            required_ok = False
            print(f"dataforseo  error    {str(e).splitlines()[0]}")
    else:
        required_ok = False
        print(f"dataforseo  missing  required; the user runs `kwr.py connect dataforseo` ({SETUP_DOC})")
    if not config.google_credentials(cfg):
        print(f"google_ads  missing  optional; the user runs `kwr.py connect google` ({SETUP_DOC})")
        print(f"gsc         missing  optional; the user runs `kwr.py connect google` ({SETUP_DOC})")
    else:
        tokens = _google_tokens()
        account = config.google_ads_account(cfg)
        if not account:
            print("google_ads  missing  no customer id; the user reruns `kwr.py connect google --customer-id ...`")
        else:
            ads = GoogleAds(tokens, account["customer_id"], account.get("login_customer_id"))
            try:
                ads.historical_metrics({"keywords": ["seo"], "language": "languageConstants/1000",
                                        "geoTargetConstants": ["geoTargetConstants/2840"], "keywordPlanNetwork": "GOOGLE_SEARCH"})
                print(f"google_ads  ok       customer {ads.customer_id}, keyword planning allowed")
            except ApiError as e:
                hint = f" ({SETUP_DOC}, Google Ads API step 4)" if "NOT_APPROVED" in str(e) or "explorer access" in str(e).lower() else ""
                print(f"google_ads  error    {str(e).splitlines()[0][:400]}{hint}")
        try:
            sites = SearchConsole(tokens).sites()
            print(f"gsc         ok       {len(sites)} properties: {', '.join(sites[:8])}")
        except ApiError as e:
            print(f"gsc         error    {str(e).splitlines()[0][:300]}")
    return required_ok


def cmd_init(args):
    slug = re.sub(r"[^a-z0-9]+", "-", args.name.lower()).strip("-")
    if not slug:
        raise SystemExit("--name needs ASCII letters or digits, as it names the run folder")
    root = Path(args.dir or Path(RUNS_DIR) / f"{dt.date.today().isoformat()}-{slug}")
    brief = {
        "name": args.name,
        "created_at": now_iso(),
        "mode": args.mode,
        "scope": args.scope,
        "seeds": args.seed or [],
        "site": args.site,
        "competitors": args.competitor or [],
        "location_code": args.location,
        "language_code": args.language,
        "device": args.device,
        "budget_usd": args.budget,
        "serp_min_overlap": args.serp_overlap,
    }
    Run.create(root, brief)
    print(f"created {root}")


def cmd_budget(args):
    run = Run.resolve(args.run)
    run.update_brief(budget_usd=args.usd)
    print(f"budget ${args.usd:.2f}, spent ${run.spent():.3f}")


def cmd_status(args):
    run = Run.resolve(args.run)
    brief = run.brief
    print(f"run {run.root}: mode {brief['mode']}, location {brief['location_code']}, language {brief['language_code']}")
    print(f"spent ${run.spent():.3f} of ${float(brief['budget_usd']):.2f}")
    for path, record in run.records():
        print(f"  {path.name}  {record['fetched_at']}  {len(record['calls'])} calls")
    judged = len(build.read_judgments(run.root))
    print(f"judgments: {judged} keywords; report: {'yes' if (run.root / 'report.md').is_file() else 'no'}")


def _gsc_property(run, gsc, explicit):
    if explicit:
        run.update_brief(gsc_property=explicit)
        return explicit
    if run.brief.get("gsc_property"):
        return run.brief["gsc_property"]
    site = run.brief.get("site") or ""
    if not site:
        raise SystemExit("the brief has no site; pass --property")
    host = urlsplit(site if "://" in site else f"https://{site}").hostname or ""
    bare = host.removeprefix("www.")
    sites = gsc.sites()
    domain = [s for s in sites if s == f"sc-domain:{bare}"]
    prefix = [s for s in sites if not s.startswith("sc-domain:") and (urlsplit(s).hostname or "").removeprefix("www.") == bare]
    https = [s for s in prefix if s.startswith("https://")]
    candidates = domain or (https if len(https) == 1 else prefix)
    if len(candidates) != 1:
        raise SystemExit(f"cannot pick one Search Console property for {site} among {sites}; pass --property")
    run.update_brief(gsc_property=candidates[0])
    return candidates[0]


def cmd_gsc(args):
    run = Run.resolve(args.run)
    gsc = SearchConsole(_google_tokens())
    prop = _gsc_property(run, gsc, args.property)
    end = dt.date.today() - dt.timedelta(days=GSC_LAG_DAYS)
    start = end - dt.timedelta(days=args.days - 1)
    meta = {"property": prop, "start_date": start.isoformat(), "end_date": end.isoformat()}
    for operation, dimensions in (("query", ["query"]), ("query_page", ["query", "page"])):
        calls, start_row = [], 0
        while start_row < args.max_rows:
            body = {"startDate": meta["start_date"], "endDate": meta["end_date"], "dimensions": dimensions,
                    "type": "web", "dataState": "final", "rowLimit": GSC_ROWS_PER_PAGE, "startRow": start_row}
            response = gsc.query(prop, body)
            calls.append({"endpoint": "searchAnalytics.query", "request": body, "response": response, "cost_usd": 0.0})
            if len(response.get("rows") or []) < GSC_ROWS_PER_PAGE:
                break
            start_row += GSC_ROWS_PER_PAGE
        _report(run, run.save_record("gsc", operation, calls, meta), calls)


def cmd_labs_ideas(args):
    run = Run.resolve(args.run)
    tasks = [{**_market(run), "keywords": chunk, "limit": args.limit} for chunk in _chunks(_seeds(run, args), LABS_SEEDS_PER_CALL)]
    _dataforseo_calls(run, "keyword_ideas", "dataforseo_labs/google/keyword_ideas/live", tasks, LABS_TASK_USD + LABS_ITEM_USD * args.limit)


def cmd_labs_suggestions(args):
    run = Run.resolve(args.run)
    tasks = [{**_market(run), "keyword": seed, "limit": args.limit} for seed in _seeds(run, args)]
    _dataforseo_calls(run, "keyword_suggestions", "dataforseo_labs/google/keyword_suggestions/live", tasks,
                      LABS_TASK_USD + LABS_ITEM_USD * args.limit, workers=4)


def cmd_labs_related(args):
    run = Run.resolve(args.run)
    tasks = [{**_market(run), "keyword": seed, "depth": args.depth, "limit": args.limit} for seed in _seeds(run, args)]
    _dataforseo_calls(run, "related_keywords", "dataforseo_labs/google/related_keywords/live", tasks,
                      LABS_TASK_USD + LABS_ITEM_USD * args.limit, workers=4)


def cmd_labs_ranked(args):
    run = Run.resolve(args.run)
    targets = args.target or run.brief.get("competitors") or []
    if not targets:
        raise SystemExit("no competitor domains: pass --target or set them with `kwr.py init --competitor`")
    tasks = [{**_market(run), "target": t, "limit": args.limit} for t in dict.fromkeys(targets)]
    _dataforseo_calls(run, "ranked_keywords", "dataforseo_labs/google/ranked_keywords/live", tasks,
                      LABS_TASK_USD + LABS_ITEM_USD * args.limit, workers=4)


def cmd_labs_competitors(args):
    run = Run.resolve(args.run)
    tasks = [{**_market(run), "keywords": chunk, "limit": args.limit} for chunk in _chunks(_seeds(run, args), LABS_SEEDS_PER_CALL)]
    _dataforseo_calls(run, "serp_competitors", "dataforseo_labs/google/serp_competitors/live", tasks,
                      LABS_TASK_USD + LABS_ITEM_USD * args.limit)


def cmd_dfs_volume(args):
    run = Run.resolve(args.run)
    keywords = _valid_for_volume(_selected_keywords(run, args))
    market = {**_market(run), "language_code": _google_language_code(run)}
    tasks = [{**market, "keywords": chunk} for chunk in _chunks(keywords, DFS_KEYWORDS_PER_TASK)]
    _dataforseo_calls(run, "search_volume", "keywords_data/google_ads/search_volume/live", tasks, ADS_VOLUME_TASK_USD)


def cmd_labs_difficulty(args):
    run = Run.resolve(args.run)
    chunks = _chunks(_selected_keywords(run, args), DFS_KEYWORDS_PER_TASK)
    tasks = [{**_market(run), "keywords": chunk} for chunk in chunks]
    _dataforseo_calls(run, "keyword_difficulty", "dataforseo_labs/google/bulk_keyword_difficulty/live", tasks,
                      LABS_TASK_USD + LABS_ITEM_USD * DFS_KEYWORDS_PER_TASK)


def cmd_labs_intent(args):
    run = Run.resolve(args.run)
    tasks = [{"language_code": run.brief["language_code"], "keywords": chunk}
             for chunk in _chunks(_selected_keywords(run, args), DFS_KEYWORDS_PER_TASK)]
    _dataforseo_calls(run, "search_intent", "dataforseo_labs/google/search_intent/live", tasks,
                      LABS_TASK_USD + LABS_ITEM_USD * DFS_KEYWORDS_PER_TASK)


def cmd_serp(args):
    run = Run.resolve(args.run)
    tasks = [{**_market(run), "keyword": k, "depth": args.depth, "device": run.brief.get("device", "desktop"), "resolve_goto_urls": True}
             for k in _selected_keywords(run, args)]
    _dataforseo_calls(run, "serp", "serp/google/organic/live/advanced", tasks,
                      SERP_PAGE_USD * math.ceil(args.depth / 10), workers=SERP_WORKERS)


def _ads_context(run, ads):
    context = run.brief.get("google_ads") or {}
    if context.get("customer_id") == ads.customer_id:
        return context
    code = _google_language_code(run)
    languages = ads.search(f"SELECT language_constant.id, language_constant.code FROM language_constant WHERE language_constant.code = '{code}'")
    if not languages:
        raise SystemExit(f"Google Ads has no language with code {code}")
    location = int(run.brief["location_code"])
    geos = ads.search(f"SELECT geo_target_constant.id, geo_target_constant.name FROM geo_target_constant WHERE geo_target_constant.id = {location}")
    if not geos:
        raise SystemExit(f"Google Ads has no geo target {location}")
    currency = ads.search("SELECT customer.currency_code FROM customer")[0]["customer"]["currencyCode"]
    context = {"customer_id": ads.customer_id, "language_id": str(languages[0]["languageConstant"]["id"]),
               "location_name": geos[0]["geoTargetConstant"]["name"], "currency_code": currency}
    run.update_brief(google_ads=context)
    return context


def _ads_base(run, context):
    return {"language": f"languageConstants/{context['language_id']}",
            "geoTargetConstants": [f"geoTargetConstants/{int(run.brief['location_code'])}"],
            "keywordPlanNetwork": "GOOGLE_SEARCH"}


def cmd_ads_ideas(args):
    run = Run.resolve(args.run)
    ads = _google_ads()
    context = _ads_context(run, ads)
    base = {**_ads_base(run, context), "includeAdultKeywords": False, "pageSize": args.limit}
    seeds = list(dict.fromkeys(args.seed or ([] if args.url or args.site else run.brief.get("seeds") or [])))
    if args.site:
        bodies = [{**base, "siteSeed": {"site": args.site}}]
    elif args.url and seeds:
        bodies = [{**base, "keywordAndUrlSeed": {"url": args.url, "keywords": seeds[:ADS_SEEDS_PER_CALL]}}]
    elif args.url:
        bodies = [{**base, "urlSeed": {"url": args.url}}]
    elif seeds:
        bodies = [{**base, "keywordSeed": {"keywords": chunk}} for chunk in _chunks(seeds, ADS_SEEDS_PER_CALL)]
    else:
        raise SystemExit("pass --seed, --url, or --site")
    jobs = [(json.dumps(b, ensure_ascii=False)[:120],
             lambda b=b: {"endpoint": "generateKeywordIdeas", "request": b, "response": ads.keyword_ideas(b), "cost_usd": 0.0})
            for b in bodies]
    _fetch_all(run, "google_ads", "keyword_ideas", jobs, meta={"currency_code": context["currency_code"]})


def cmd_ads_metrics(args):
    run = Run.resolve(args.run)
    ads = _google_ads()
    context = _ads_context(run, ads)
    base = {**_ads_base(run, context), "historicalMetricsOptions": {"includeAverageCpc": True}}
    bodies = [{**base, "keywords": chunk} for chunk in _chunks(_selected_keywords(run, args), ADS_KEYWORDS_PER_CALL)]
    jobs = [(f"{len(b['keywords'])} keywords",
             lambda b=b: {"endpoint": "generateKeywordHistoricalMetrics", "request": b, "response": ads.historical_metrics(b), "cost_usd": 0.0})
            for b in bodies]
    _fetch_all(run, "google_ads", "historical_metrics", jobs, meta={"currency_code": context["currency_code"]})


def cmd_labs_page_keywords(args):
    run = Run.resolve(args.run)
    keywords = _selected_keywords(run, args)
    if args.url and len(keywords) != 1:
        raise SystemExit("--url names the page for one keyword: pass exactly one --keyword with it")
    candidates = {k: [args.url] if args.url else build.top_page_urls(run, k)[:args.attempts] for k in keywords}
    missing = [k for k, pages in candidates.items() if not pages]
    if missing:
        print(f"no resolved, non-social result in a saved SERP for {len(missing)} keywords; fetch them with `kwr.py serp`: "
              + ", ".join(missing[:10]), file=sys.stderr)
    candidates = {k: pages for k, pages in candidates.items() if pages}
    if not candidates:
        raise SystemExit("nothing to fetch: no selected keyword has a saved SERP with a resolved, non-social result")
    each = LABS_TASK_USD + LABS_ITEM_USD * args.limit
    attempts = sum(len(pages) for pages in candidates.values())
    run.reserve(each * attempts)
    spend.require(each * attempts, "DataForSEO", f"page_keywords, up to {attempts} calls for {len(candidates)} keywords",
                  scope=str(run.root.resolve()), budget_usd=float(run.brief["budget_usd"]))
    dfs = _dataforseo()
    path = "dataforseo_labs/google/ranked_keywords/live"

    def mine(keyword, pages):
        calls = []
        for url in pages:
            task = {**_market(run), "target": url, "limit": args.limit, "tag": keyword,
                    "filters": [["ranked_serp_element.serp_item.rank_group", "<=", args.max_rank]]}
            response = dfs.post(path, task)
            calls.append({"endpoint": path, "request": task, "response": response, "cost_usd": float(response.get("cost") or 0)})
            if any(True for _ in build._dfs_items(response)):
                break
        return calls

    jobs = [(keyword, lambda k=keyword, p=pages: mine(k, p)) for keyword, pages in candidates.items()]
    calls, failures = [], []
    with concurrent.futures.ThreadPoolExecutor(max_workers=min(4, len(jobs))) as pool:
        futures = {pool.submit(fn): label for label, fn in jobs}
        for future in concurrent.futures.as_completed(futures):
            try:
                calls += future.result()
            except ApiError as e:
                failures.append(f"{futures[future]}: {e}")
    if calls:
        calls.sort(key=lambda c: json.dumps(c["request"], ensure_ascii=False, sort_keys=True))
        _report(run, run.save_record("dataforseo", "page_keywords", calls), calls)
    if failures:
        raise SystemExit("failed calls (successful ones were saved):\n" + "\n".join(failures))


def _autocomplete_queries(seed, language, letters):
    family = "zh" if language.lower().startswith("zh") else "en"
    queries = [seed, f"{seed} "]
    queries += [f"{seed} {suffix}" for suffix in AUTOCOMPLETE_SUFFIXES[family]]
    queries += [f"{prefix} {seed}" for prefix in AUTOCOMPLETE_PREFIXES[family]]
    if letters:
        queries += [f"{seed} {c}" for c in "abcdefghijklmnopqrstuvwxyz0123456789"]
    return list(dict.fromkeys(queries))


def cmd_autocomplete(args):
    run = Run.resolve(args.run)
    language = run.brief["language_code"]
    country = COUNTRY_BY_LOCATION.get(int(run.brief["location_code"]))
    calls, failures = [], []
    for seed in _seeds(run, args):
        for query in _autocomplete_queries(seed, language, args.letters):
            request = {"q": query, "hl": language, "gl": country}
            try:
                calls.append({"endpoint": "suggestqueries", "request": request, "response": google_suggest(query, language, country),
                              "cost_usd": 0.0})
            except ApiError as e:
                failures.append(f"{query}: {e}")
                if len(failures) >= 3 and not calls:
                    break
            time.sleep(AUTOCOMPLETE_PAUSE_SECONDS)
    if calls:
        _report(run, run.save_record("google_suggest", "autocomplete", calls), calls)
    if failures:
        raise SystemExit("failed autocomplete queries (successful ones were saved):\n" + "\n".join(failures[:10]))


def cmd_estimate(args):
    seed_calls = math.ceil(args.seeds / LABS_SEEDS_PER_CALL) if args.seeds else 0
    rows = [
        ("labs-ideas", seed_calls, LABS_TASK_USD + LABS_ITEM_USD * LIMITS["labs-ideas"]),
        ("labs-suggestions", args.heads, LABS_TASK_USD + LABS_ITEM_USD * LIMITS["labs-suggestions"]),
        ("labs-related", args.heads, LABS_TASK_USD + LABS_ITEM_USD * LIMITS["labs-related"]),
        ("labs-competitors", seed_calls, LABS_TASK_USD + LABS_ITEM_USD * LIMITS["labs-competitors"]),
        ("labs-ranked", args.competitors, LABS_TASK_USD + LABS_ITEM_USD * LIMITS["labs-ranked"]),
        ("dfs-volume", math.ceil(args.kept / DFS_KEYWORDS_PER_TASK) if args.kept else 0, ADS_VOLUME_TASK_USD),
        ("labs-difficulty", math.ceil(args.kept / DFS_KEYWORDS_PER_TASK) if args.kept else 0,
         LABS_TASK_USD + LABS_ITEM_USD * min(args.kept, DFS_KEYWORDS_PER_TASK)),
        ("serp", args.serp, SERP_PAGE_USD),
        ("labs-page-keywords", args.page_keywords * PAGE_ATTEMPTS, LABS_TASK_USD + LABS_ITEM_USD * LIMITS["labs-page-keywords"]),
    ]
    total = sum(calls * each for _, calls, each in rows)
    print(f"{'command':<20}{'calls':>7}{'per call':>11}{'subtotal':>11}")
    for name, calls, each in rows:
        if calls:
            print(f"{name:<20}{calls:>7}{'$%.4f' % each:>11}{'$%.3f' % (calls * each):>11}")
    print(f"{'DataForSEO total':<38}{'$%.2f' % total:>11}")
    print("free: Google Ads API, Search Console, Google autocomplete")
    print(f"budget to propose: ${math.ceil(total * 1.25 * 2) / 2:.2f} (the total plus a quarter for retries and follow-ups)")


def cmd_build(args):
    run = Run.resolve(args.run)
    outputs = build.render(run)
    for name, text in outputs.items():
        (run.root / name).write_text(text)
    print(f"built {run.root}: {outputs['keywords.csv'].count(chr(10)) - 1} keywords, {outputs['clusters.csv'].count(chr(10)) - 1} clusters")


def cmd_check(args):
    run = Run.resolve(args.run)
    errors = build.check(run)
    for error in errors:
        print(error)
    if errors:
        raise SystemExit(1)
    print(f"{run.root}: every number in report.md tables matches the API-derived CSVs")
