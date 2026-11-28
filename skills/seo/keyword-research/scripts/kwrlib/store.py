from __future__ import annotations

import datetime as dt
import json
from pathlib import Path

RUNS_DIR = "keyword-research"


class BudgetError(Exception):
    pass


def now_iso():
    return dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds")


class Run:
    def __init__(self, root):
        self.root = Path(root)
        if not (self.root / "brief.json").is_file():
            raise SystemExit(f"{self.root}: not a keyword research run (no brief.json); create one with `kwr.py init`")

    @classmethod
    def create(cls, root, brief):
        root = Path(root)
        if (root / "brief.json").exists():
            raise SystemExit(f"{root}: run already exists")
        (root / "raw").mkdir(parents=True)
        (root / "brief.json").write_text(json.dumps(brief, indent=2, ensure_ascii=False) + "\n")
        return cls(root)

    @classmethod
    def resolve(cls, arg=None):
        if arg:
            return cls(arg)
        runs = sorted(Path(RUNS_DIR).glob("*/brief.json"), key=lambda p: json.loads(p.read_text()).get("created_at", ""))
        if not runs:
            raise SystemExit(f"no run under ./{RUNS_DIR}/; create one with `kwr.py init`")
        return cls(runs[-1].parent)

    @property
    def brief(self):
        return json.loads((self.root / "brief.json").read_text())

    def update_brief(self, **fields):
        brief = {**self.brief, **fields}
        (self.root / "brief.json").write_text(json.dumps(brief, indent=2, ensure_ascii=False) + "\n")

    @property
    def raw_dir(self):
        return self.root / "raw"

    def records(self):
        return [(p, json.loads(p.read_text())) for p in sorted(self.raw_dir.glob("*.json"))]

    def spent(self):
        return sum(call.get("cost_usd", 0.0) for _, record in self.records() for call in record["calls"])

    def reserve(self, estimate_usd):
        budget = float(self.brief["budget_usd"])
        spent = self.spent()
        if spent + estimate_usd > budget + 1e-9:
            raise BudgetError(
                f"this call needs up to ${estimate_usd:.3f} but ${spent:.3f} of the ${budget:.2f} budget is spent; "
                f"ask the user, then raise it with `kwr.py budget <usd>`")

    def save_record(self, source, operation, calls, meta=None):
        seq = len(list(self.raw_dir.glob("*.json"))) + 1
        path = self.raw_dir / f"{seq:03d}-{source}-{operation}.json"
        record = {"source": source, "operation": operation, "fetched_at": now_iso(), "meta": meta or {}, "calls": calls}
        path.write_text(json.dumps(record, ensure_ascii=False, indent=1) + "\n")
        return path
