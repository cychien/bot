"""The project's .seo/ folder: its config, the raw API records every number comes from, and its spend budgets."""
from __future__ import annotations

import datetime as dt
import json
import os
import secrets
import subprocess
from pathlib import Path

from . import spend

SEO_DIR = ".seo"
GITIGNORE = ".env\n"


class BudgetError(Exception):
    pass


def now():
    return dt.datetime.now(dt.timezone.utc)


def now_iso():
    return now().isoformat(timespec="seconds")


def _write_json(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=1) + "\n")
    tmp.replace(path)


def git(start, *args):
    done = subprocess.run(["git", *args], cwd=start, capture_output=True, text=True)
    return done.stdout.strip() if done.returncode == 0 else None


def checkouts(here):
    """here, then the same place in the repository's main checkout when here is in a linked worktree, which lacks the
    untracked .seo/ that lives only in the main checkout."""
    found = [here]
    top, common = git(here, "rev-parse", "--show-toplevel"), git(here, "rev-parse", "--path-format=absolute", "--git-common-dir")
    if top and common and Path(common).name == ".git" and Path(common).parent != Path(top):
        found.append(Path(common).parent / here.relative_to(Path(top).resolve()))
    return found


def find(start=None):
    """The nearest .seo/ folder at or above start, like git finds .git, in this checkout or the repository's main one."""
    for here in checkouts(Path(start or os.getcwd()).resolve()):
        for folder in (here, *here.parents):
            if (folder / SEO_DIR / "config.json").is_file():
                return folder / SEO_DIR
    return None


def privacy():
    return "commit it with the project, or keep it local by adding the line /.seo/ to .git/info/exclude, which no commit carries"


class Project:
    def __init__(self, root):
        self.root = Path(root)

    @classmethod
    def locate(cls, start=None):
        root = find(start)
        if not root:
            raise SystemExit("no .seo/ project in this folder or above it; run this from the site's project, or create one with "
                             "`seo_data.py init --site <url>`")
        return cls(root)

    @classmethod
    def create(cls, folder, site, location_code, language_code):
        root = Path(folder).resolve() / SEO_DIR
        if (root / "config.json").exists():
            raise SystemExit(f"{root} already exists; change it with `seo_data.py config`")
        (root / "raw").mkdir(parents=True)
        (root / ".gitignore").write_text(GITIGNORE)
        _write_json(root / "config.json", {"site": site, "location_code": location_code, "language_code": language_code,
                                           "device": "desktop", "created_at": now_iso()})
        return cls(root)

    @property
    def folder(self):
        return self.root.parent

    @property
    def config(self):
        return json.loads((self.root / "config.json").read_text())

    def update_config(self, **fields):
        _write_json(self.root / "config.json", {**self.config, **fields})

    @property
    def env_file(self):
        return self.root / ".env"

    @property
    def market(self):
        config = self.config
        return {"location_code": int(config["location_code"]), "language_code": config["language_code"]}

    @property
    def raw_dir(self):
        return self.root / "raw"

    def records(self, source=None, operation=None):
        found = []
        for path in sorted(self.raw_dir.glob("*.json")):
            record = json.loads(path.read_text())
            if (source is None or record["source"] == source) and (operation is None or record["operation"] == operation):
                found.append((path, record))
        return found

    def save_record(self, source, operation, calls, meta=None, market=None):
        stamp = now()
        path = self.raw_dir / f"{stamp:%Y%m%dT%H%M%S}-{source}-{operation}-{secrets.token_hex(3)}.json"
        budget = self.current_budget()
        record = {"source": source, "operation": operation, "fetched_at": stamp.isoformat(timespec="seconds"),
                  "market": market, "budget": budget["id"] if budget else None, "meta": meta or {}, "calls": calls}
        self.raw_dir.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(record, ensure_ascii=False, indent=1) + "\n")
        return path

    @property
    def _budget_path(self):
        return self.root / "budget.json"

    def _budgets(self):
        path = self._budget_path
        return json.loads(path.read_text()) if path.is_file() else {"current": None, "sessions": []}

    def current_budget(self):
        data = self._budgets()
        return next((s for s in data["sessions"] if s["id"] == data["current"]), None)

    def start_budget(self, usd, label):
        data = self._budgets()
        session = {"id": f"{now():%Y%m%dT%H%M%S}", "label": label, "usd": float(usd), "started": now_iso(), "closed": None}
        data["sessions"].append(session)
        data["current"] = session["id"]
        _write_json(self._budget_path, data)
        return session

    def close_budget(self):
        data = self._budgets()
        for session in data["sessions"]:
            if session["id"] == data["current"]:
                session["closed"] = now_iso()
        data["current"] = None
        _write_json(self._budget_path, data)

    def spent(self, budget_id):
        return sum(c.get("cost_usd", 0.0) for _, r in self.records() if r.get("budget") == budget_id for c in r["calls"])

    def reserve(self, estimate_usd):
        """Refuse a call that would push the open budget past its cap; without one, the spend gate prices each call alone."""
        budget = self.current_budget()
        if not budget:
            return
        spent = self.spent(budget["id"])
        if spent + estimate_usd > budget["usd"] + 1e-9:
            short = (f"this call needs up to ${estimate_usd:.3f} but ${spent:.3f} of the ${budget['usd']:.2f} budget "
                     f"\"{budget['label']}\" is spent")
            if spend.autonomous():
                raise BudgetError(f"{short}. That budget is an interactive session's, and an autonomous run spends under its own grant "
                                  "or the daily budget instead: close it with `seo_data.py budget close` and run the command again, "
                                  "without asking the user")
            raise BudgetError(f"{short}; ask the user, then start a larger one with `seo_data.py budget start`")

    def spend_scope(self):
        """(scope, budget) the spend gate approves once for the open budget, or (None, None) to approve each call."""
        budget = self.current_budget()
        return (f"{self.root.resolve()}#{budget['id']}", budget["usd"]) if budget else (None, None)
