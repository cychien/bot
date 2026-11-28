#!/usr/bin/env python3
# guard: spend-gate
"""Publish a page that passed its checks: only after a passing review of the current source and a technical check with no
failure, only with the user's approval through guard's gate, and recorded so the monitor runs its day-14 and day-28 checks."""
from __future__ import annotations

import argparse
import datetime as dt
import subprocess
import sys
from pathlib import Path

SEO_DATA = Path(__file__).resolve().parents[2] / "seo-data" / "scripts"
if not (SEO_DATA / "seodata").is_dir():
    sys.exit(f"seo-page needs the seo-data skill installed beside it (looked in {SEO_DATA.parent})")
sys.path.insert(0, str(SEO_DATA))

from seodata import spend  # noqa: E402
from seodata.pages import PageFolder  # noqa: E402
from seodata.project import Project  # noqa: E402


def blockers(page):
    data = page.data
    found = []
    reviews = data.get("reviews") or []
    if not reviews or reviews[-1]["verdict"] != "pass":
        found.append("the latest review did not pass (seo-review)")
    else:
        reviewed = dt.datetime.fromisoformat(reviews[-1]["at"]).timestamp() + 1
        changed = [s for s in data.get("sources") or [] if Path(s).exists() and Path(s).stat().st_mtime > reviewed]
        if changed:
            found.append(f"{', '.join(changed)} changed after the last review (seo-review)")
    tech = page.root / "tech.md"
    if not tech.is_file():
        found.append("no technical check of the page (seo-tech-check with --slug)")
    elif "| FAIL |" in tech.read_text():
        found.append(f"the technical check in {tech} has failures")
    return found


def cmd_publish(args):
    page = PageFolder(Project.locate(), args.slug)
    found = blockers(page)
    if found:
        raise SystemExit(f"{args.slug} cannot be published yet:\n- " + "\n- ".join(found))
    data = page.data
    lost = (data.get("diff_gate") or {}).get("lost") or []
    detail = (f"publish {data.get('url') or args.slug} by running `{args.command}`; review passed {data['reviews'][-1]['at'][:10]}, "
              f"technical check clean" + (f"; the diff gate lists {len(lost)} lost elements: {'; '.join(lost)}" if lost else ""))
    spend.require(0, "publish", detail, ask=True)
    result = subprocess.run(args.command, shell=True)
    if result.returncode:
        page.log(f"publish command failed with exit {result.returncode}: {args.command}")
        raise SystemExit(f"`{args.command}` failed with exit {result.returncode}; the page is not marked published")
    page.save(published=dt.date.today().isoformat(), url=args.url or data.get("url"), publish_command=args.command)
    page.advance("published", f"published with `{args.command}`")
    page.log(f"published with `{args.command}`")
    print(f"{args.slug}: published; the seo-monitor skill records its day-14 and day-28 checks")


def parser():
    p = argparse.ArgumentParser(prog="publish.py", description=__doc__)
    sub = p.add_subparsers(dest="command_name", required=True)
    s = sub.add_parser("publish", help="run the project's publish command once the page passed its checks and the user approved")
    s.add_argument("slug")
    s.add_argument("--command", required=True, help="what makes the page live, from .seo/site.md")
    s.add_argument("--url", help="the live URL, when page.json does not already name it")
    s.set_defaults(func=cmd_publish)
    s = sub.add_parser("status", help="list what still blocks publishing")
    s.add_argument("slug")
    s.set_defaults(func=lambda args: print("\n".join(blockers(PageFolder(Project.locate(), args.slug))) or "ready to publish"))
    return p


def main(argv=None):
    args = parser().parse_args(argv)
    if spend.estimating() and args.command_name != "publish":
        spend.require(0, "nothing", f"{args.command_name} is free")
    args.func(args)
    return 0


if __name__ == "__main__":
    sys.exit(main())
