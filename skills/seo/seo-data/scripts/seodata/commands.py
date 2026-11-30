from __future__ import annotations

import concurrent.futures
import datetime as dt
import getpass
import json
import math
import sys
import time
from pathlib import Path
from urllib.parse import urlsplit

from . import config, gateway, google_auth, project as projects, records, spend
from .http import ApiError
from .project import Project
from .sources import DataForSEO, DataForSEOGateway, GoogleAds, GoogleAdsGateway, SearchConsole, SearchConsoleGateway, google_suggest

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
PAGE_ATTEMPTS = 3
SETUP_DOC = "references/setup.md"
LIMITS = {"labs-ideas": 700, "labs-suggestions": 200, "labs-related": 300, "labs-ranked": 500, "labs-competitors": 20,
          "labs-page-keywords": 100, "ads-ideas": 1000}
AUTOCOMPLETE_PAUSE_SECONDS = 0.2
AUTOCOMPLETE_SUFFIXES = {
    "zh": ["推薦", "比較", "價格", "評價", "哪裡買", "怎麼", "教學", "是什麼", "ptt", "dcard"],
    "en": ["best", "vs", "price", "review", "alternative", "how to", "for", "near me"],
}
AUTOCOMPLETE_PREFIXES = {"zh": ["如何", "哪個", "最好的"], "en": ["best", "how to", "what is"]}
COUNTRY_BY_LOCATION = {2158: "tw", 2344: "hk", 2840: "us", 2392: "jp", 2826: "gb", 2124: "ca", 2036: "au", 2702: "sg", 2458: "my"}
CONFIG_KEYS = {"site": str, "gsc_property": str, "location_code": int, "language_code": str, "device": str,
               "google_ads_customer_id": str}


def _chunks(items, size):
    return [items[i:i + size] for i in range(0, len(items), size)]


def _project_env():
    found = projects.find()
    return Project(found).env_file if found else None


def _credentials():
    return config.load(_project_env())


def _dataforseo():
    cfg = _credentials()
    connected = gateway.config()
    if connected:
        return DataForSEOGateway(connected[0])
    creds = config.dataforseo_credentials(cfg)
    if not creds:
        raise SystemExit(f"DataForSEO is not connected; the user must run `seo_data.py connect dataforseo` ({SETUP_DOC})")
    return DataForSEO(*creds)


def _google_tokens():
    google = config.google_credentials(_credentials())
    if not google:
        raise SystemExit(f"Google is not connected; the user must run `seo_data.py connect google` ({SETUP_DOC})")
    return google_auth.TokenProvider(google)


def _google_ads_client(account):
    if gateway.config():
        return GoogleAdsGateway(account["customer_id"], account.get("login_customer_id"))
    return GoogleAds(_google_tokens(), account["customer_id"], account.get("login_customer_id"))


def _google_ads(project=None):
    override = project.config.get("google_ads_customer_id") if project else None
    account = config.google_ads_account(_credentials(), override)
    if not account:
        raise SystemExit(f"no Google Ads customer id; the user must run `seo_data.py connect google --customer-id ...` ({SETUP_DOC})")
    return _google_ads_client(account)


def _search_console():
    return SearchConsoleGateway() if gateway.config() else SearchConsole(_google_tokens())


def _budget_line(project):
    budget = project.current_budget()
    if not budget:
        return "no budget open"
    return f"budget \"{budget['label']}\" spent ${project.spent(budget['id']):.3f} of ${budget['usd']:.2f}"


def _report(project, path, calls):
    cost = sum(c.get("cost_usd", 0.0) for c in calls)
    print(f"saved {path.relative_to(project.folder)}: {len(calls)} calls, ${cost:.4f}; {_budget_line(project)}")


def _fetch_all(project, source, operation, jobs, workers=1, meta=None, market=None):
    calls, failures = [], []
    with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, min(workers, len(jobs)))) as pool:
        futures = {pool.submit(fn): label for label, fn in jobs}
        for future in concurrent.futures.as_completed(futures):
            try:
                result = future.result()
                calls += result if isinstance(result, list) else [result]
            except ApiError as e:
                failures.append(f"{futures[future]}: {e}")
    if calls:
        calls.sort(key=lambda c: json.dumps(c["request"], ensure_ascii=False, sort_keys=True))
        _report(project, project.save_record(source, operation, calls, meta, market), calls)
    if failures:
        raise SystemExit("failed calls (successful ones were saved):\n" + "\n".join(failures))


def _approve(project, usd, detail):
    project.reserve(usd)
    if gateway.config():
        spend.require(0, "DataForSEO through the skills gateway",
                      f"{detail}; the gateway prices it and runs it once the user approved it or the run's grant covers it")
        return
    scope, budget = project.spend_scope()
    spend.require(usd, "DataForSEO", detail, scope=scope, budget_usd=budget)


def _dataforseo_calls(project, operation, path, tasks, estimate_each, workers=1):
    _approve(project, estimate_each * len(tasks), f"{operation}, {len(tasks)} call{'' if len(tasks) == 1 else 's'}")
    dfs = _dataforseo()

    def call(task):
        response = dfs.post(path, task)
        return {"endpoint": path, "request": task, "response": response, "cost_usd": float(response.get("cost") or 0)}

    jobs = [(json.dumps(task, ensure_ascii=False)[:120], lambda t=task: call(t)) for task in tasks]
    _fetch_all(project, "dataforseo", operation, jobs, workers, market=project.market)


def _google_language_code(project):
    # Google Ads, and DataForSEO's Google Ads endpoints, spell zh-TW as zh_TW; Labs and SERP use zh-TW.
    return project.config["language_code"].replace("-", "_")


def _valid_for_volume(keywords):
    valid = [k for k in keywords if len(k) <= DFS_KEYWORD_MAX_CHARS and len(k.split()) <= DFS_KEYWORD_MAX_WORDS]
    skipped = sorted(set(keywords) - set(valid))
    if skipped:
        print(f"skipped {len(skipped)} keywords over {DFS_KEYWORD_MAX_CHARS} characters or {DFS_KEYWORD_MAX_WORDS} words", file=sys.stderr)
    return valid


def _keywords(project, args, source, operation):
    """The --keyword and --keywords-file keywords, without those this operation fetched within --stale-days."""
    keywords = list(args.keyword or [])
    if args.keywords_file:
        path = Path(args.keywords_file)
        if not path.is_file():
            raise SystemExit(f"{path}: no such keywords file")
        keywords += [line.strip() for line in path.read_text().splitlines() if line.strip()]
    keywords = list(dict.fromkeys(records.norm(k) for k in keywords))
    if not keywords:
        raise SystemExit("no keywords: pass --keyword or --keywords-file")
    if args.stale_days:
        fresh = records.fresh_keywords(project, source, operation, args.stale_days)
        stale = [k for k in keywords if k not in fresh]
        if len(stale) < len(keywords):
            print(f"skipped {len(keywords) - len(stale)} keywords fetched within {args.stale_days} days", file=sys.stderr)
        if not stale:
            print(f"nothing to fetch: every keyword was fetched within {args.stale_days} days", file=sys.stderr)
            raise SystemExit(0)
        keywords = stale
    return keywords


def _seeds(args, required=True):
    """The --seed and --seeds-file seeds, in order, without repeats."""
    seeds = list(args.seed or [])
    if args.seeds_file:
        path = Path(args.seeds_file)
        if not path.is_file():
            raise SystemExit(f"{path}: no such seeds file")
        seeds += [line.split("\t", 1)[0].strip() for line in path.read_text().splitlines()]
    seeds = list(dict.fromkeys(s for s in seeds if s))
    if required and not seeds:
        raise SystemExit("no seeds: pass --seed or --seeds-file")
    return seeds


def _connect_dataforseo(cfg, login, path):
    if sys.stdin.isatty():
        login = login or input("DataForSEO API login: ").strip()
        cfg["dataforseo"] = {"login": login, "password": getpass.getpass("DataForSEO API password: ")}
    elif not config.dataforseo_credentials(cfg):
        cfg["dataforseo"] = {"login": login or cfg.get("dataforseo", {}).get("login", ""),
                             "password": cfg.get("dataforseo", {}).get("password", "")}
        config.save(cfg, path)
        opener = f"`open -t {path}`" if sys.platform == "darwin" else "an editor"
        raise SystemExit(f"No terminal to prompt in. Fill DATAFORSEO_LOGIN and DATAFORSEO_PASSWORD in {path} "
                         f"(only you can read it; {opener} opens it), then rerun `seo_data.py connect dataforseo` to verify.")
    dfs = DataForSEO(*config.dataforseo_credentials(cfg))
    balance = dfs.balance()
    config.save(cfg, path)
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


def _target_env(args):
    if not args.project:
        return config.skill_env_file()
    found = projects.find()
    if not found:
        raise SystemExit("--project needs a .seo/ project in this folder or above it")
    return Project(found).env_file


def cmd_connect(args):
    path = _target_env(args)
    cfg = config.load_file(path)
    if args.service == "dataforseo":
        _connect_dataforseo(cfg, args.login, path)
        return
    secret = json.loads(_client_secret_file(args.client_secret).read_text())
    client = secret.get("installed") or secret.get("web") or secret
    token = google_auth.authorize(client["client_id"], client["client_secret"])
    cfg["google"] = {"client_id": client["client_id"], "client_secret": client["client_secret"], "refresh_token": token["refresh_token"]}
    if args.customer_id:
        cfg["google_ads"] = {"customer_id": args.customer_id.replace("-", ""),
                             "login_customer_id": (args.login_customer_id or "").replace("-", "") or None}
    config.save(cfg, path)
    print(f"Google connected. Saved to {path}")
    _doctor()


def cmd_doctor(args):
    if not _doctor():
        raise SystemExit(1)


def _doctor():
    found = projects.find()
    project = Project(found) if found else None
    files = config.sources(project.env_file if project else None)
    print(f"credentials {', '.join(map(str, files)) or 'none yet; see .env.example'}")
    print(f"project     {project.root if project else 'none in this folder or above'}")
    cfg = _credentials()
    required_ok = True
    connected = gateway.config()
    if connected:
        try:
            dfs = _dataforseo()
            status = dfs.status()
            dfs.check_access()
            grant = status.get("grant")
            run = "each paid call waits for the user's passkey" if not grant or grant["status"] != "active" else (
                f"this run may spend ${grant['cap_usd'] - grant['spent_usd']:.2f} more without asking")
            print(f"gateway     ok       {connected[0]} as {status['token']}; today ${status['spent_usd']:.2f} spent; {run}")
            print(f"dataforseo  ok       through the gateway, balance ${dfs.balance():.2f}")
        except (ApiError, KeyError) as e:
            required_ok = False
            print(f"gateway     error    {str(e).splitlines()[0]}")
        if config.dataforseo_credentials(cfg):
            print("dataforseo  warning  DATAFORSEO_LOGIN and DATAFORSEO_PASSWORD are still set on this machine; the gateway holds "
                  "them now, so remove them from the .env files listed above")
    elif config.dataforseo_credentials(cfg):
        try:
            dfs = _dataforseo()
            dfs.check_access()
            print(f"dataforseo  ok       balance ${dfs.balance():.2f}")
        except ApiError as e:
            required_ok = False
            print(f"dataforseo  error    {str(e).splitlines()[0]}")
    else:
        required_ok = False
        print(f"dataforseo  missing  required; the user runs `seo_data.py connect dataforseo` ({SETUP_DOC})")
    local_google = [var for var in ("SEO_GOOGLE_CLIENT_ID", "SEO_GOOGLE_CLIENT_SECRET", "SEO_GOOGLE_REFRESH_TOKEN") if config.is_set(cfg, var)]
    if connected and local_google:
        print(f"google      warning  {', '.join(local_google)} are still set on this machine; the gateway holds them now, so remove "
              "them from the .env files listed above")
    if not connected and not config.google_credentials(cfg):
        print(f"google_ads  missing  optional; the user runs `seo_data.py connect google` ({SETUP_DOC})")
        print(f"gsc         missing  optional; the user runs `seo_data.py connect google` ({SETUP_DOC})")
        return required_ok
    via = ", through the gateway" if connected else ""
    override = project.config.get("google_ads_customer_id") if project else None
    account = config.google_ads_account(cfg, override)
    if not account:
        print("google_ads  missing  no customer id; the user reruns `seo_data.py connect google --customer-id ...`")
    else:
        ads = _google_ads_client(account)
        try:
            ads.historical_metrics({"keywords": ["seo"], "language": "languageConstants/1000",
                                    "geoTargetConstants": ["geoTargetConstants/2840"], "keywordPlanNetwork": "GOOGLE_SEARCH"})
            print(f"google_ads  ok       customer {ads.customer_id}, keyword planning allowed{via}")
        except ApiError as e:
            hint = f" ({SETUP_DOC}, Google Ads API step 4)" if "NOT_APPROVED" in str(e) or "explorer access" in str(e).lower() else ""
            print(f"google_ads  error    {str(e).splitlines()[0][:400]}{hint}")
    try:
        sites = _search_console().sites()
        print(f"gsc         ok       {len(sites)} properties: {', '.join(sites[:8])}{via}")
    except ApiError as e:
        print(f"gsc         error    {str(e).splitlines()[0][:300]}")
    return required_ok


def cmd_init(args):
    root = Project.create(args.dir or ".", args.site, args.location, args.language).root
    print(f"created {root}; {projects.privacy()}")


def cmd_config(args):
    project = Project.locate()
    updates = {}
    for pair in args.set or []:
        key, sep, value = pair.partition("=")
        if not sep or key not in CONFIG_KEYS:
            raise SystemExit(f"--set takes key=value with key one of {', '.join(CONFIG_KEYS)}")
        updates[key] = CONFIG_KEYS[key](value)
    if updates:
        project.update_config(**updates)
    print(json.dumps(project.config, ensure_ascii=False, indent=1))


def cmd_budget(args):
    project = Project.locate()
    if args.action == "start":
        if args.usd is None or not args.label:
            raise SystemExit("budget start takes the amount and --for <what it pays for>")
        session = project.start_budget(args.usd, args.label)
        print(f"opened budget \"{session['label']}\" of ${session['usd']:.2f}; the first paid call asks the user to approve it")
    elif args.action == "close":
        project.close_budget()
        print("budget closed; paid calls are approved one at a time until another opens")
    else:
        print(_budget_line(project))


def cmd_status(args):
    project = Project.locate()
    cfg = project.config
    print(f"project {project.root}: site {cfg.get('site')}, location {cfg['location_code']}, language {cfg['language_code']}")
    print(_budget_line(project))
    found = project.records()
    by_kind = {}
    for _, record in found:
        key = f"{record['source']}/{record['operation']}"
        by_kind[key] = by_kind.get(key, 0) + 1
    print(f"{len(found)} records: " + ", ".join(f"{k} {n}" for k, n in sorted(by_kind.items())))


def _gsc_property(project, gsc, explicit):
    if explicit:
        project.update_config(gsc_property=explicit)
        return explicit
    if project.config.get("gsc_property"):
        return project.config["gsc_property"]
    site = project.config.get("site") or ""
    if not site:
        raise SystemExit("the project has no site; set it with `seo_data.py config --set site=<url>` or pass --property")
    host = urlsplit(site if "://" in site else f"https://{site}").hostname or ""
    bare = host.removeprefix("www.")
    sites = gsc.sites()
    domain = [s for s in sites if s == f"sc-domain:{bare}"]
    prefix = [s for s in sites if not s.startswith("sc-domain:") and (urlsplit(s).hostname or "").removeprefix("www.") == bare]
    https = [s for s in prefix if s.startswith("https://")]
    candidates = domain or (https if len(https) == 1 else prefix)
    if len(candidates) != 1:
        raise SystemExit(f"cannot pick one Search Console property for {site} among {sites}; pass --property")
    project.update_config(gsc_property=candidates[0])
    return candidates[0]


def _gsc_window(args):
    if args.start or args.end:
        if not (args.start and args.end):
            raise SystemExit("--start and --end go together")
        return dt.date.fromisoformat(args.start), dt.date.fromisoformat(args.end)
    end = dt.date.today() - dt.timedelta(days=GSC_LAG_DAYS)
    return end - dt.timedelta(days=args.days - 1), end


def fetch_gsc(project, dimensions, start, end, page=None, explicit_property=None, max_rows=50000):
    """Fetch Search Console rows for one window and save them as a record; (record path, calls)."""
    gsc = _search_console()
    prop = _gsc_property(project, gsc, explicit_property)
    meta = {"property": prop, "start_date": start.isoformat(), "end_date": end.isoformat(), "page": page}
    calls, start_row = [], 0
    while start_row < max_rows:
        body = {"startDate": meta["start_date"], "endDate": meta["end_date"], "dimensions": dimensions,
                "type": "web", "dataState": "final", "rowLimit": GSC_ROWS_PER_PAGE, "startRow": start_row}
        if page:
            body["dimensionFilterGroups"] = [{"filters": [{"dimension": "page", "operator": "equals", "expression": page}]}]
        response = gsc.query(prop, body)
        calls.append({"endpoint": "searchAnalytics.query", "request": body, "response": response, "cost_usd": 0.0})
        if len(response.get("rows") or []) < GSC_ROWS_PER_PAGE:
            break
        start_row += GSC_ROWS_PER_PAGE
    return project.save_record("gsc", "_".join(dimensions), calls, meta), calls


def cmd_gsc(args):
    project = Project.locate()
    start, end = _gsc_window(args)
    dimensions = [d.strip() for d in args.dimensions.split(",") if d.strip()]
    _report(project, *fetch_gsc(project, dimensions, start, end, args.page, args.property, args.max_rows))


def cmd_inspect(args):
    project = Project.locate()
    gsc = _search_console()
    prop = _gsc_property(project, gsc, args.property)
    calls = []
    for url in dict.fromkeys(args.url):
        body = {"inspectionUrl": url, "siteUrl": prop, "languageCode": project.config["language_code"]}
        calls.append({"endpoint": "urlInspection.index.inspect", "request": body, "response": gsc.inspect(body), "cost_usd": 0.0})
    path = project.save_record("gsc", "inspect", calls, {"property": prop})
    _report(project, path, calls)
    for call in calls:
        status = (call["response"].get("inspectionResult") or {}).get("indexStatusResult") or {}
        print(f"{call['request']['inspectionUrl']}  {status.get('verdict')}  {status.get('coverageState')}  "
              f"last crawl {status.get('lastCrawlTime', 'never')}")


def _autocomplete_queries(seed, language, letters):
    family = "zh" if language.lower().startswith("zh") else "en"
    queries = [seed, f"{seed} "]
    queries += [f"{seed} {suffix}" for suffix in AUTOCOMPLETE_SUFFIXES[family]]
    queries += [f"{prefix} {seed}" for prefix in AUTOCOMPLETE_PREFIXES[family]]
    if letters:
        queries += [f"{seed} {c}" for c in "abcdefghijklmnopqrstuvwxyz0123456789"]
    return list(dict.fromkeys(queries))


def cmd_autocomplete(args):
    project = Project.locate()
    language = project.config["language_code"]
    country = COUNTRY_BY_LOCATION.get(int(project.config["location_code"]))
    seeds = _seeds(args, required=not args.letters_for)
    lettered = set(args.letters_for or [])
    calls, failures = [], []
    for seed in dict.fromkeys([*seeds, *(args.letters_for or [])]):
        for query in _autocomplete_queries(seed, language, args.letters or seed in lettered):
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
        _report(project, project.save_record("google_suggest", "autocomplete", calls, market=project.market), calls)
    if failures:
        raise SystemExit("failed autocomplete queries (successful ones were saved):\n" + "\n".join(failures[:10]))


def cmd_labs_ideas(args):
    project = Project.locate()
    tasks = [{**project.market, "keywords": chunk, "limit": args.limit} for chunk in _chunks(_seeds(args), LABS_SEEDS_PER_CALL)]
    _dataforseo_calls(project, "keyword_ideas", "dataforseo_labs/google/keyword_ideas/live", tasks, LABS_TASK_USD + LABS_ITEM_USD * args.limit)


def cmd_labs_suggestions(args):
    project = Project.locate()
    tasks = [{**project.market, "keyword": seed, "limit": args.limit} for seed in _seeds(args)]
    _dataforseo_calls(project, "keyword_suggestions", "dataforseo_labs/google/keyword_suggestions/live", tasks,
                      LABS_TASK_USD + LABS_ITEM_USD * args.limit, workers=4)


def cmd_labs_related(args):
    project = Project.locate()
    tasks = [{**project.market, "keyword": seed, "depth": args.depth, "limit": args.limit} for seed in _seeds(args)]
    _dataforseo_calls(project, "related_keywords", "dataforseo_labs/google/related_keywords/live", tasks,
                      LABS_TASK_USD + LABS_ITEM_USD * args.limit, workers=4)


def cmd_labs_ranked(args):
    project = Project.locate()
    tasks = [{**project.market, "target": t, "limit": args.limit} for t in dict.fromkeys(args.target)]
    _dataforseo_calls(project, "ranked_keywords", "dataforseo_labs/google/ranked_keywords/live", tasks,
                      LABS_TASK_USD + LABS_ITEM_USD * args.limit, workers=4)


def cmd_labs_competitors(args):
    project = Project.locate()
    tasks = [{**project.market, "keywords": chunk, "limit": args.limit} for chunk in _chunks(_seeds(args), LABS_SEEDS_PER_CALL)]
    _dataforseo_calls(project, "serp_competitors", "dataforseo_labs/google/serp_competitors/live", tasks,
                      LABS_TASK_USD + LABS_ITEM_USD * args.limit)


def cmd_dfs_volume(args):
    project = Project.locate()
    keywords = _valid_for_volume(_keywords(project, args, "dataforseo", "search_volume"))
    market = {**project.market, "language_code": _google_language_code(project)}
    tasks = [{**market, "keywords": chunk} for chunk in _chunks(keywords, DFS_KEYWORDS_PER_TASK)]
    _dataforseo_calls(project, "search_volume", "keywords_data/google_ads/search_volume/live", tasks, ADS_VOLUME_TASK_USD)


def cmd_labs_difficulty(args):
    project = Project.locate()
    chunks = _chunks(_keywords(project, args, "dataforseo", "keyword_difficulty"), DFS_KEYWORDS_PER_TASK)
    tasks = [{**project.market, "keywords": chunk} for chunk in chunks]
    _dataforseo_calls(project, "keyword_difficulty", "dataforseo_labs/google/bulk_keyword_difficulty/live", tasks,
                      LABS_TASK_USD + LABS_ITEM_USD * DFS_KEYWORDS_PER_TASK)


def cmd_labs_intent(args):
    project = Project.locate()
    tasks = [{"language_code": project.config["language_code"], "keywords": chunk}
             for chunk in _chunks(_keywords(project, args, "dataforseo", "search_intent"), DFS_KEYWORDS_PER_TASK)]
    _dataforseo_calls(project, "search_intent", "dataforseo_labs/google/search_intent/live", tasks,
                      LABS_TASK_USD + LABS_ITEM_USD * DFS_KEYWORDS_PER_TASK)


def cmd_serp(args):
    project = Project.locate()
    tasks = [{**project.market, "keyword": k, "depth": args.depth, "device": project.config.get("device", "desktop"),
              "resolve_goto_urls": True} for k in _keywords(project, args, "dataforseo", "serp")]
    _dataforseo_calls(project, "serp", "serp/google/organic/live/advanced", tasks,
                      SERP_PAGE_USD * math.ceil(args.depth / 10), workers=SERP_WORKERS)


def cmd_labs_page_keywords(args):
    project = Project.locate()
    keywords = _keywords(project, args, "dataforseo", "page_keywords")
    if args.url and len(keywords) != 1:
        raise SystemExit("--url names the page for one keyword: pass exactly one --keyword with it")
    candidates = {k: [args.url] if args.url else records.top_page_urls(project, k)[:args.attempts] for k in keywords}
    missing = [k for k, pages in candidates.items() if not pages]
    if missing:
        print(f"no resolved, non-social result in a saved SERP for {len(missing)} keywords; fetch them with `seo_data.py serp`: "
              + ", ".join(missing[:10]), file=sys.stderr)
    candidates = {k: pages for k, pages in candidates.items() if pages}
    if not candidates:
        raise SystemExit("nothing to fetch: no selected keyword has a saved SERP with a resolved, non-social result")
    each = LABS_TASK_USD + LABS_ITEM_USD * args.limit
    attempts = sum(len(pages) for pages in candidates.values())
    _approve(project, each * attempts, f"page_keywords, up to {attempts} calls for {len(candidates)} keywords")
    dfs = _dataforseo()
    path = "dataforseo_labs/google/ranked_keywords/live"

    def mine(keyword, pages):
        calls = []
        for url in pages:
            task = {**project.market, "target": url, "limit": args.limit, "tag": keyword,
                    "filters": [["ranked_serp_element.serp_item.rank_group", "<=", args.max_rank]]}
            response = dfs.post(path, task)
            calls.append({"endpoint": path, "request": task, "response": response, "cost_usd": float(response.get("cost") or 0)})
            if any(True for _ in records.dfs_items(response)):
                break
        return calls

    jobs = [(keyword, lambda k=keyword, p=pages: mine(k, p)) for keyword, pages in candidates.items()]
    _fetch_all(project, "dataforseo", "page_keywords", jobs, workers=4, market=project.market)


def _ads_context(project, ads):
    context = project.config.get("google_ads") or {}
    market = project.market
    if context.get("customer_id") == ads.customer_id and context.get("market") == market:
        return context
    code = _google_language_code(project)
    languages = ads.search(f"SELECT language_constant.id, language_constant.code FROM language_constant WHERE language_constant.code = '{code}'")
    if not languages:
        raise SystemExit(f"Google Ads has no language with code {code}")
    location = market["location_code"]
    geos = ads.search(f"SELECT geo_target_constant.id, geo_target_constant.name FROM geo_target_constant WHERE geo_target_constant.id = {location}")
    if not geos:
        raise SystemExit(f"Google Ads has no geo target {location}")
    currency = ads.search("SELECT customer.currency_code FROM customer")[0]["customer"]["currencyCode"]
    context = {"customer_id": ads.customer_id, "market": market, "language_id": str(languages[0]["languageConstant"]["id"]),
               "location_name": geos[0]["geoTargetConstant"]["name"], "currency_code": currency}
    project.update_config(google_ads=context)
    return context


def _ads_base(project, context):
    return {"language": f"languageConstants/{context['language_id']}",
            "geoTargetConstants": [f"geoTargetConstants/{project.market['location_code']}"],
            "keywordPlanNetwork": "GOOGLE_SEARCH"}


def cmd_ads_ideas(args):
    project = Project.locate()
    seeds = _seeds(args, required=False)
    if not (seeds or args.url or args.site):
        raise SystemExit("pass --seed, --seeds-file, --url, or --site")
    if args.per_seed and args.url:
        raise SystemExit("--per-seed asks for each seed's ideas alone; it does not combine with --url")
    if args.url and len(seeds) > ADS_SEEDS_PER_CALL:
        raise SystemExit(f"--url combines with at most {ADS_SEEDS_PER_CALL} seeds; Google Ads ignores the rest")
    ads = _google_ads(project)
    context = _ads_context(project, ads)
    base = {**_ads_base(project, context), "includeAdultKeywords": False, "pageSize": args.limit}
    bodies = [{**base, "siteSeed": {"site": args.site}}] if args.site else []
    if args.url and seeds:
        bodies.append({**base, "keywordAndUrlSeed": {"url": args.url, "keywords": seeds}})
    elif args.url:
        bodies.append({**base, "urlSeed": {"url": args.url}})
    elif seeds:
        groups = [[seed] for seed in seeds] if args.per_seed else _chunks(seeds, ADS_SEEDS_PER_CALL)
        bodies += [{**base, "keywordSeed": {"keywords": group}} for group in groups]
    jobs = [(json.dumps(b, ensure_ascii=False)[:120],
             lambda b=b: {"endpoint": "generateKeywordIdeas", "request": b, "response": ads.keyword_ideas(b), "cost_usd": 0.0})
            for b in bodies]
    _fetch_all(project, "google_ads", "keyword_ideas", jobs, meta={"currency_code": context["currency_code"]}, market=project.market)


def cmd_ads_metrics(args):
    project = Project.locate()
    ads = _google_ads(project)
    context = _ads_context(project, ads)
    base = {**_ads_base(project, context), "historicalMetricsOptions": {"includeAverageCpc": True}}
    keywords = _keywords(project, args, "google_ads", "historical_metrics")
    bodies = [{**base, "keywords": chunk} for chunk in _chunks(keywords, ADS_KEYWORDS_PER_CALL)]
    jobs = [(f"{len(b['keywords'])} keywords",
             lambda b=b: {"endpoint": "generateKeywordHistoricalMetrics", "request": b, "response": ads.historical_metrics(b), "cost_usd": 0.0})
            for b in bodies]
    _fetch_all(project, "google_ads", "historical_metrics", jobs, meta={"currency_code": context["currency_code"]}, market=project.market)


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
    print("free: Google Ads API, Search Console, URL inspection, Google autocomplete")
    print(f"budget to propose: ${math.ceil(total * 1.25 * 2) / 2:.2f} (the total plus a quarter for retries and follow-ups)")
