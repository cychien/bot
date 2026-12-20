import argparse
import json
import sys
from datetime import datetime, timedelta
from decimal import Decimal
from zoneinfo import ZoneInfo


def summarize(records, weekly, now):
    bounds = {}
    if weekly:
        end = (now - timedelta(days=(now.weekday() - 4) % 7)).replace(hour=17, minute=0, second=0, microsecond=0)
        if end > now:
            end -= timedelta(days=7)
        start = end - timedelta(days=7)
        bounds = {"start": start.isoformat(), "end_exclusive": end.isoformat()}

    issues = {}
    seen = set()
    for record in records:
        event = record["value"]
        ts = Decimal(event["ts"])
        if weekly and not int(start.timestamp()) <= ts < int(end.timestamp()):
            continue
        source = (event["channel_id"], ts)
        if source in seen:
            continue
        seen.add(source)
        for item in event["items"]:
            issue = issues.setdefault(item["issue"], {**item, "reporters": set()})
            issue["reporters"].add(event["user_id"])
            issue["importance"] = max(issue["importance"], item["importance"])
    for issue in issues.values():
        issue["reporter_count"] = len(issue.pop("reporters"))
    ranked = sorted(issues.values(), key=lambda i: (-i["importance"], -i["reporter_count"], i["issue"]))
    return {**bounds, "issues": ranked}


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--weekly", action="store_true")
    args = parser.parse_args()
    print(json.dumps(summarize(json.load(sys.stdin), args.weekly, datetime.now(ZoneInfo("Asia/Taipei"))), ensure_ascii=False))
