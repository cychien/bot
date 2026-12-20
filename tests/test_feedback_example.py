import runpy
import unittest
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo


summarize = runpy.run_path(str(Path(__file__).resolve().parents[1] / "spec/examples/product-feedback/report.py"))["summarize"]


class FeedbackExample(unittest.TestCase):
    def test_weekly_ranking_uses_only_unique_reporters_and_severity_within_the_window(self):
        now = datetime(2026, 12, 18, 17, 0, tzinfo=ZoneInfo("Asia/Taipei"))
        end = int(now.timestamp())
        start = end - 7 * 86400

        def event(at, user, issue, severity):
            item = {"issue": issue, "importance": severity}
            return {"value": {"ts": str(at), "channel_id": "C1", "user_id": user, "items": [item]}}

        reports = [
            event(start - 1, "U4", "login", 4),
            event(start, "U1", "login", 2),
            event(start + 1, "U1", "login", 1),
            event(start + 2, "U2", "login", 2),
            event(start + 3, "U3", "sync", 3),
            event(end - 1, "U2", "export", 2),
            event(end, "U4", "export", 4),
        ]
        result = summarize([*reports, *reports], True, now)
        self.assertEqual([(r["issue"], r["importance"], r["reporter_count"]) for r in result["issues"]],
                         [("sync", 3, 1), ("login", 2, 2), ("export", 2, 1)])
        self.assertEqual(summarize(reports, False, now)["issues"][0]["reporter_count"], 3)
