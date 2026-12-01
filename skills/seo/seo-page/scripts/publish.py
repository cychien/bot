#!/usr/bin/env python3
# guard: spend-gate
"""Publish a page that passed its checks: only after a passing review of the current source and a technical check with no
failure, and recorded with its date and URL, which the seo-monitor skill reads when the user runs it. It never waits for
the user; in an autonomous run, the seo-page skill runs it only when the user allowed the exact command up front.

A repository that ran the land skill's setup publishes through a pull request the user reviews instead, so `publish`
refuses there: `pr-opened` records the pull request land opened, and `landed` stamps the page published with the
merge's date once land reports the merge."""
from __future__ import annotations

import argparse
import datetime as dt
import json
import subprocess
import sys
from pathlib import Path

SEO_DATA = Path(__file__).resolve().parents[2] / "seo-data" / "scripts"
if not (SEO_DATA / "seodata").is_dir():
    sys.exit(f"seo-page needs the seo-data skill installed beside it (looked in {SEO_DATA.parent})")
sys.path.insert(0, str(SEO_DATA))

from seodata import spend  # noqa: E402
from seodata.pages import PageFolder, changed_since_review  # noqa: E402
from seodata.project import Project  # noqa: E402

LAND_CONFIG = ".github/land.json"
REMOTE_DEFAULTS = ("origin/HEAD", "origin/main", "origin/master")
WAITING = {
    "held": "it waits for the user's review on GitHub, and goes live when they approve it",
    "parked": "the land skill parked it after two fix rounds, so it needs the user",
    "pending": "its checks are still running",
}


def blockers(page):
    data = page.data
    found = []
    reviews = data.get("reviews") or []
    if not reviews or reviews[-1]["verdict"] != "pass":
        found.append("the latest review did not pass (seo-review)")
    else:
        changed = changed_since_review(data)
        if changed:
            found.append(f"{', '.join(changed)} changed after the last review (seo-review)")
    tech = page.root / "tech.md"
    if not tech.is_file():
        found.append("no technical check of the page (seo-tech-check with --slug)")
    elif "| FAIL |" in tech.read_text():
        found.append(f"the technical check in {tech} has failures")
    return found


def git(cwd, *args):
    try:
        r = subprocess.run(["git", "-C", str(cwd), *args], capture_output=True, text=True, timeout=10)
    except (OSError, subprocess.TimeoutExpired):
        return None
    return r.stdout if r.returncode == 0 else None


def land_configs(cwd):
    """[(where, text)] of the land config in the working tree and on the remote default branch as last fetched."""
    top = git(cwd, "rev-parse", "--show-toplevel")
    if top is None:
        return []
    top = Path(top.strip())
    found = [(str(top / LAND_CONFIG), (top / LAND_CONFIG).read_text())] if (top / LAND_CONFIG).is_file() else []
    for ref in REMOTE_DEFAULTS:
        text = git(top, "show", f"{ref}:{LAND_CONFIG}")
        if text is not None:
            return found + [(f"{ref}:{LAND_CONFIG}", text)]
    return found


def gated_by(cwd):
    """Why the repository lands through gated pull requests, or None. A config whose mode cannot be read counts as
    gated, so a broken file never reopens the direct route."""
    gated = "this repository lands through the land skill's pull requests"
    for where, text in land_configs(cwd):
        try:
            mode = json.loads(text).get("mode")
        except (ValueError, AttributeError):
            return f"{where} does not parse, so {gated}"
        if mode not in ("gated", "local-merge"):
            return f"{where} names no mode land knows ({mode!r}), so {gated}"
        if mode == "gated":
            return f"{where} says {gated}"
    return None


def land_cli():
    """The land skill's CLI: installed beside this skill, or in the `shared` bundle of a source checkout."""
    skills = Path(__file__).resolve().parents[2]
    for cli in (skills / "land" / "scripts" / "land.py", skills.parent / "shared" / "land" / "scripts" / "land.py"):
        if cli.is_file():
            return cli
    raise SystemExit(f"this repository lands through the land skill, which is not installed beside seo-page (looked in {skills})")


def landing(pr):
    """`land.py status <pr> --json`: {"pr", "class", "url", "merged_at"}, read from GitHub by the land skill, so this
    script never holds a GitHub token."""
    r = subprocess.run([sys.executable, str(land_cli()), "status", str(pr), "--json"], capture_output=True, text=True)
    lines = r.stdout.strip().splitlines()
    try:
        found = json.loads(lines[-1]) if lines else None
    except ValueError:
        found = None
    if not isinstance(found, dict) or not {"class", "url"} <= found.keys():
        raise SystemExit(f"land.py status {pr} gave no answer: {(r.stdout + r.stderr).strip() or f'exit {r.returncode}'}")
    return found


def merge_date(merged_at):
    """The local calendar day of GitHub's merge time, the day the page went live for seo-monitor's follow-ups."""
    return dt.datetime.fromisoformat(merged_at.replace("Z", "+00:00")).astimezone().date().isoformat()


def settle(page, url=None):
    """Move a page at pr-opened by its pull request's state; True once it is published."""
    data = page.data
    if data.get("stage") == "published":
        print(f"{page.slug}: already published on {data.get('published')}")
        return True
    if data.get("stage") != "pr-opened" or not data.get("pr"):
        raise SystemExit(f"{page.slug} has no open pull request on record; record it with `publish.py pr-opened {page.slug} --pr <number>`")
    found = landing(data["pr"])
    if found["class"] == "merged":
        if not found.get("merged_at"):
            raise SystemExit(f"{found['url']} merged, but GitHub gave no merge time; run landed again")
        published = merge_date(found["merged_at"])
        page.save(published=published, merged_at=found["merged_at"], url=url or data.get("url"), publish_command=f"land {found['url']}")
        page.advance("published", f"its pull request {found['url']} merged at {found['merged_at']}")
        page.log(f"published: {found['url']} merged at {found['merged_at']}")
        print(f"{page.slug}: published on {published}, when {found['url']} merged")
        return True
    if found["class"] == "closed":
        page.advance("reviewed", f"its pull request {found['url']} was closed unmerged")
        page.log(f"{found['url']} was closed unmerged; back at reviewed")
        print(f"{page.slug}: {found['url']} was closed without merging, so the page is unpublished and back at reviewed")
        return False
    why = WAITING.get(found["class"], f"the land skill is still landing it (`land.py next {found['url']}`)")
    print(f"{page.slug}: {found['url']} is {found['class']}; {why}")
    return False


def refuse_gated(cwd, slug, what):
    why = gated_by(cwd)
    if why:
        raise SystemExit(f"{slug} cannot {what} here: {why}, so the page goes live only when the user approves its pull request "
                         "on GitHub. Commit the page's sources, "
                         "hand them to `land.py next --title <title> --body-file <file> --preview-path <the page's path>`, then record "
                         f"the pull request with `publish.py pr-opened {slug} --pr <number>`.")


def cmd_publish(args):
    project = Project.locate()
    page = PageFolder(project, args.slug)
    refuse_gated(project.root, args.slug, "be published with its own command")
    found = blockers(page)
    if found:
        raise SystemExit(f"{args.slug} cannot be published yet:\n- " + "\n- ".join(found))
    data = page.data
    lost = (data.get("diff_gate") or {}).get("lost") or []
    if lost:
        print(f"publishing although the diff gate lists {len(lost)} lost elements: {'; '.join(lost)}")
    result = subprocess.run(args.command, shell=True)
    if result.returncode:
        page.log(f"publish command failed with exit {result.returncode}: {args.command}")
        raise SystemExit(f"`{args.command}` failed with exit {result.returncode}; the page is not marked published")
    page.save(published=dt.date.today().isoformat(), url=args.url or data.get("url"), publish_command=args.command)
    page.advance("published", f"published with `{args.command}`")
    page.log(f"published with `{args.command}`")
    print(f"{args.slug}: published")


def cmd_pr_opened(args):
    page = PageFolder(Project.locate(), args.slug)
    found = blockers(page)
    if found:
        raise SystemExit(f"{args.slug} has no business in a pull request yet:\n- " + "\n- ".join(found))
    data = page.data
    pr = landing(args.pr)
    if pr["class"] == "closed":
        raise SystemExit(f"{pr['url']} is closed; land the page with a pull request that is open")
    if data.get("pr") == pr["url"] and data.get("stage") in ("pr-opened", "published"):
        print(f"{args.slug}: {pr['url']} is already on record")
    else:
        page.save(pr=pr["url"])
        page.advance("pr-opened", f"its pull request {pr['url']} is open")
        page.log(f"pull request {pr['url']} opened")
        print(f"{args.slug}: pull request {pr['url']} recorded")
    if pr["class"] == "merged":
        settle(page, args.url)


def cmd_landed(args):
    project = Project.locate()
    if bool(args.slug) == args.all:
        raise SystemExit("name one page, or pass --all for every page whose pull request is open")
    if args.slug:
        return 0 if settle(PageFolder(project, args.slug), args.url) else 1
    waiting = [p.parent.name for p in sorted((project.root / "pages").glob("*/page.json"))
               if json.loads(p.read_text()).get("stage") == "pr-opened"]
    unread = []
    for slug in waiting:
        try:
            settle(PageFolder(project, slug))
        except SystemExit as e:
            print(f"{slug}: {e}")
            unread.append(slug)
    if not waiting:
        print("no page waits on a pull request")
    return 1 if unread else 0


def parser():
    p = argparse.ArgumentParser(prog="publish.py", description=__doc__)
    sub = p.add_subparsers(dest="command_name", required=True)
    s = sub.add_parser("publish", help="run the project's publish command once the page passed its checks")
    s.add_argument("slug")
    s.add_argument("--command", required=True, help="what makes the page live, from .seo/site.md")
    s.add_argument("--url", help="the live URL, when page.json does not already name it")
    s.set_defaults(func=cmd_publish)
    s = sub.add_parser("pr-opened", help="record the page's pull request, in a repository that lands through the land skill")
    s.add_argument("slug")
    s.add_argument("--pr", required=True, help="the pull request land opened: a number, owner/name#number, or its URL")
    s.add_argument("--url", help="the live URL, when page.json does not already name it")
    s.set_defaults(func=cmd_pr_opened)
    s = sub.add_parser("landed", help="mark the page published once its pull request merged; exit 1 while it still waits")
    s.add_argument("slug", nargs="?")
    s.add_argument("--all", action="store_true", help="every page whose pull request is open, as seo-monitor runs it")
    s.add_argument("--url", help="the live URL, when page.json does not already name it")
    s.set_defaults(func=cmd_landed)
    s = sub.add_parser("status", help="list what still blocks publishing")
    s.add_argument("slug")
    s.set_defaults(func=lambda args: print("\n".join(blockers(PageFolder(Project.locate(), args.slug))) or "ready to publish"))
    return p


def main(argv=None):
    args = parser().parse_args(argv)
    if spend.estimating():
        spend.require(0, "nothing", f"{args.command_name} is free")
    return args.func(args) or 0


if __name__ == "__main__":
    sys.exit(main())
