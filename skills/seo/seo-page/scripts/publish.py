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
import dataclasses
import datetime as dt
import hashlib
import json
import subprocess
import sys
from pathlib import Path
from typing import Callable, Optional

SEO_DATA = Path(__file__).resolve().parents[2] / "seo-data" / "scripts"
if not (SEO_DATA / "seodata").is_dir():
    sys.exit(f"seo-page needs the seo-data skill installed beside it (looked in {SEO_DATA.parent})")
sys.path.insert(0, str(SEO_DATA))

from seodata import spend  # noqa: E402
from seodata.pages import PageFolder, changed_since_review  # noqa: E402
from seodata.project import Project  # noqa: E402

LAND_CONFIG = ".github/land.json"
GATED = "this repository lands through the land skill's pull requests"
WAITING = {
    "held": "it waits for the user's review on GitHub, and goes live when they approve it",
    "parked": "the land skill parked it after two fix rounds, so it needs the user",
    "pending": "its checks are still running",
}


@dataclasses.dataclass(frozen=True)
class Gate:
    """Why the repository at `top` lands through gated pull requests. `globs` holds, for every gated config read, where it
    was read and whether a repo-relative path is under its content or design globs, by land's own matcher; None when a
    config cannot be read."""

    why: str
    top: Path
    globs: Optional[tuple[tuple[str, Callable[[str], bool]], ...]]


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


def remote_default_refs(top):
    """The remote default branch's ref when origin/HEAD names one that exists; otherwise, origin/HEAD unknown or naming a
    branch pruned after a rename, every origin branch, so a default branch of any name still counts and an unknown
    default fails closed."""
    head = (git(top, "symbolic-ref", "--quiet", "refs/remotes/origin/HEAD") or "").strip()
    if head and git(top, "rev-parse", "--verify", "--quiet", f"{head}^{{commit}}") is not None:
        return [head]
    listed = git(top, "for-each-ref", "--format=%(refname)", "refs/remotes/origin/") or ""
    return [ref for ref in listed.split() if ref != "refs/remotes/origin/HEAD"]


def land_configs(top):
    """[(where, text)] of the land config on the remote default branch as last fetched, then in the working tree."""
    found = []
    for ref in remote_default_refs(top):
        text = git(top, "show", f"{ref}:{LAND_CONFIG}")
        if text is not None:
            found.append((f"{ref.removeprefix('refs/remotes/')}:{LAND_CONFIG}", text))
    if (top / LAND_CONFIG).is_file():
        found.append((str(top / LAND_CONFIG), (top / LAND_CONFIG).read_text()))
    return found


def find_land_cli():
    """The land skill's CLI: installed beside this skill, or in the `shared` bundle of a source checkout; None without it."""
    skills = Path(__file__).resolve().parents[2]
    for cli in (skills / "land" / "scripts" / "land.py", skills.parent / "shared" / "land" / "scripts" / "land.py"):
        if cli.is_file():
            return cli
    return None


def land_cli():
    cli = find_land_cli()
    if cli is None:
        raise SystemExit(f"{GATED}, but the land skill is not installed beside seo-page (looked in {Path(__file__).resolve().parents[2]})")
    return cli


def land_lib(cli):
    """land's own policy and workspace modules, from the CLI's folder: the one definition of a readable config, its
    globs, and a GitHub remote."""
    scripts = str(cli.parent)
    if scripts not in sys.path:
        sys.path.insert(0, scripts)
    from land_lib import policy, workspace
    return policy, workspace


def gate(cwd):
    """The Gate of the repository holding `cwd`, or None when no land config says it is gated. A config that land cannot
    read, or one with no land skill beside this one to read it, counts as gated, so a broken file never reopens the
    direct route."""
    top = git(cwd, "rev-parse", "--show-toplevel")
    if top is None:
        return None
    top = Path(top.strip())
    configs = land_configs(top)
    if not configs:
        return None
    cli = find_land_cli()
    if cli is None:
        return Gate(f"{configs[0][0]} exists, but the land skill that reads it is not installed beside seo-page, so {GATED}", top, None)
    policy, _ = land_lib(cli)
    gated = []
    for where, text in configs:
        try:
            data = json.loads(text)
        except ValueError:
            return Gate(f"{where} does not parse, so {GATED}", top, None)
        problems = policy.config_problems(data)
        if problems:
            return Gate(f"{where} is not a config land can read ({'; '.join(problems)}), so {GATED}", top, None)
        if data["mode"] == "gated":
            rules = policy.rules(text)
            gated.append((where, lambda path, rules=rules: any(not r.startswith("gate:") for r in policy.review_reasons((path,), rules))))
    return Gate(f"{gated[0][0]} says {GATED}", top, tuple(gated)) if gated else None


def gates(project):
    """The Gates of the repository the command runs in and of the one holding the project's .seo/, which differ when an
    ungated submodule sits inside a gated project: either one being gated gates the page."""
    found = {}
    for where in (Path.cwd(), project.folder):
        one = gate(where)
        if one and one.top.resolve() not in found:
            found[one.top.resolve()] = one
    return list(found.values())


def repo_path(top, source):
    """A page source as the repo-relative POSIX path land's globs and a pull request's files use."""
    try:
        return Path(source).resolve().relative_to(top.resolve()).as_posix()
    except ValueError:
        return source


def suggested_glob(path):
    parts = path.split("/")
    return f"{parts[0]}/**" if len(parts) > 1 else path


def gate_problems(page, found):
    """Why the page cannot land through these gates: a config land cannot read, or a source the user would never be asked
    to review, because some gated config read covers it with none of its content or design globs."""
    problems = []
    for one in found:
        if one.globs is None:
            problems.append(f"{one.why}; it has to be fixed before anything lands")
            continue
        for path in (repo_path(one.top, s) for s in page.data.get("sources") or []):
            problems += [f"{path} is outside the content and design globs of {where}, so its pull request would merge on green with no "
                         f"preview and no review. Adding a content glob that covers it, such as `{suggested_glob(path)}`, is the user's "
                         "setup decision (`land.py setup`): tell them, and land nothing until it is there."
                         for where, covers in one.globs if not covers(path)]
    return problems


def origin_repo(top):
    url = git(top, "remote", "get-url", "origin")
    if not url:
        return None
    _, workspace = land_lib(land_cli())
    repo = workspace.repo_of_url(url)
    return repo.slug if repo else None


def landing(pr):
    """`land.py status <pr> --json`: {"pr", "class", "url", "merged_at", "repo", "files"}, read from GitHub by the land
    skill, so this script never holds a GitHub token."""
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
    """Move a page at pr-opened by its pull request's state; True once it is published. Nothing is written when
    page.json moved to another pull request while this one was read."""
    data = page.data
    if data.get("stage") == "published":
        if url and not data.get("url") and page.save(expect={"stage": "published", "url": data.get("url")}, url=url) is not None:
            page.log(f"live URL set to {url}")
            print(f"{page.slug}: already published on {data.get('published')}; its live URL is now {url}")
        else:
            print(f"{page.slug}: already published on {data.get('published')}")
        return True
    if data.get("stage") != "pr-opened" or not data.get("pr"):
        raise SystemExit(f"{page.slug} has no open pull request on record; record it with `publish.py pr-opened {page.slug} --pr <number>`")
    found = landing(data["pr"])
    read = {"pr": data["pr"], "stage": "pr-opened"}

    def moved():
        print(f"{page.slug}: page.json moved to {page.data.get('pr')} while {found['url']} was read, so nothing is stamped; run landed again")
        return False

    if found["class"] == "merged":
        live = url or page.data.get("url")
        if not live:
            print(f"{page.slug}: {found['url']} merged, but page.json names no live URL; run "
                  f"`publish.py landed {page.slug} --url <live url>` to mark it published")
            return False
        if not found.get("merged_at"):
            raise SystemExit(f"{found['url']} merged, but GitHub gave no merge time; run landed again")
        published = merge_date(found["merged_at"])
        if page.advance("published", f"its pull request {found['url']} merged at {found['merged_at']}", expect=read, published=published,
                        merged_at=found["merged_at"], url=live, publish_command=f"land {found['url']}") is None:
            return moved()
        page.log(f"published: {found['url']} merged at {found['merged_at']}")
        print(f"{page.slug}: published on {published}, when {found['url']} merged")
        return True
    if found["class"] == "closed":
        if page.advance("reviewed", f"its pull request {found['url']} was closed unmerged", expect=read) is None:
            return moved()
        page.log(f"{found['url']} was closed unmerged; back at reviewed")
        print(f"{page.slug}: {found['url']} was closed without merging, so the page is unpublished and back at reviewed")
        return False
    why = WAITING.get(found["class"], f"the land skill is still landing it (`land.py next {found['url']}`)")
    print(f"{page.slug}: {found['url']} is {found['class']}; {why}")
    return False


def cmd_publish(args):
    project = Project.locate()
    page = PageFolder(project, args.slug)
    found = gates(project)
    if found:
        raise SystemExit(f"{args.slug} cannot be published with its own command here: {found[0].why}, so the page goes live only when the "
                         "user approves its pull request on GitHub. Commit the page's sources, hand them to `land.py next --title "
                         "<title> --body-file <file> --preview-path <the page's path>`, then record the pull request with "
                         f"`publish.py pr-opened {args.slug} --pr <number>`.")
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


def blob_digest(top, commit, path):
    """sha256 of a file's bytes at a commit, as `source_hashes` hashes the working tree; None when the file is not there."""
    try:
        r = subprocess.run(["git", "-C", str(top), "show", f"{commit}:{path}"], capture_output=True, timeout=30)
    except (OSError, subprocess.TimeoutExpired):
        return None
    return hashlib.sha256(r.stdout).hexdigest() if r.returncode == 0 else None


def unreviewed_head(page, top, pr, sources):
    """Why the pull request's head does not carry the version of the page the latest passing review read, or None. The
    head is fetched from origin when this checkout does not have it."""
    read = (page.data.get("reviews") or [{}])[-1].get("sources")
    if read is None:
        return "the latest passing review recorded no source hashes, so review the page again (seo-review)"
    head = pr.get("head")
    if not head:
        return f"land gave no head commit for {pr['url']}; run pr-opened again"
    if git(top, "cat-file", "-e", f"{head}^{{commit}}") is None:
        try:
            subprocess.run(["git", "-C", str(top), "fetch", "--quiet", "--no-tags", "origin", head], capture_output=True, timeout=120)
        except (OSError, subprocess.TimeoutExpired):
            pass
        if git(top, "cat-file", "-e", f"{head}^{{commit}}") is None:
            return f"{head[:12]}, the head of {pr['url']}, could not be fetched from origin"
    differ = [source for source, path in sources.items() if blob_digest(top, head, path) != read.get(source)]
    if differ:
        return (f"at {head[:12]}, {pr['url']} carries a version of {', '.join(differ)} the passing review did not read; land the "
                "reviewed version, or review the page again")
    return None


def cmd_pr_opened(args):
    project = Project.locate()
    page = PageFolder(project, args.slug)
    found = blockers(page)
    if found:
        raise SystemExit(f"{args.slug} has no business in a pull request yet:\n- " + "\n- ".join(found))
    gated = gates(project)
    if not gated:
        raise SystemExit(f"{args.slug}: this repository does not land through the land skill's pull requests (no gated "
                         f"{LAND_CONFIG}), so publish the page with `publish.py publish {args.slug} --command <...>`")
    found = gate_problems(page, gated)
    if found:
        raise SystemExit(f"{args.slug} cannot land through a pull request yet:\n- " + "\n- ".join(found))
    pr = landing(args.pr)
    if pr["class"] == "closed":
        raise SystemExit(f"{pr['url']} is closed; land the page with a pull request that is open")
    origins = {one.top: origin_repo(one.top) for one in gated}
    home = next((top for top, origin in origins.items() if origin and origin == pr.get("repo")), None)
    if home is None:
        named = ", ".join(origin or "a repository not on GitHub" for origin in origins.values())
        raise SystemExit(f"{pr['url']} is in {pr.get('repo') or 'an unknown repository'}, not {named}, this checkout's origin; "
                         "record the pull request land opened here")
    sources = {source: repo_path(home, source) for source in page.data.get("sources") or []}
    if not set(sources.values()) & set(pr.get("files") or []):
        raise SystemExit(f"{pr['url']} changes none of the page's sources ({', '.join(sources.values())}); record the pull request that "
                         "carries the page")
    target = pr.get("stack_base") or pr.get("base")
    if not target or target != pr.get("default_branch"):
        raise SystemExit(f"{pr['url']} merges into {target}, not {pr.get('default_branch')}, the repository's default branch; "
                         "land the page into it")
    why = unreviewed_head(page, home, pr, sources)
    if why:
        raise SystemExit(f"{args.slug} cannot record {pr['url']}: {why}")
    data = page.data
    if args.url:
        page.save(url=args.url)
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


def cmd_status(args):
    project = Project.locate()
    page = PageFolder(project, args.slug)
    found = blockers(page) + gate_problems(page, gates(project))
    print("\n".join(found) or "ready to publish")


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
    s.add_argument("--url", help="the live URL the page will have, kept for when the pull request merges")
    s.set_defaults(func=cmd_pr_opened)
    s = sub.add_parser("landed", help="mark the page published once its pull request merged; exit 1 while it still waits")
    s.add_argument("slug", nargs="?")
    s.add_argument("--all", action="store_true", help="every page whose pull request is open, as seo-monitor runs it")
    s.add_argument("--url", help="the live URL, when page.json does not already name it")
    s.set_defaults(func=cmd_landed)
    s = sub.add_parser("status", help="list what still blocks publishing, and in a gated repository what blocks landing")
    s.add_argument("slug")
    s.set_defaults(func=cmd_status)
    return p


def main(argv=None):
    args = parser().parse_args(argv)
    if spend.estimating():
        spend.require(0, "nothing", f"{args.command_name} is free")
    return args.func(args) or 0


if __name__ == "__main__":
    sys.exit(main())
