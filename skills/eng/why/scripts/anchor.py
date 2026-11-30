#!/usr/bin/env python3
"""anchor: the why skill's code anchor in one run - blame, history, commit messages, PR numbers, ticket ids, and the
pull requests themselves, for one or more line ranges.

usage:
  anchor.py TARGET [TARGET ...] [--commits N] [--out DIR]
  anchor.py --diff REV [--commits N] [--out DIR]

A TARGET is <file>:<start>-<end>, <file>:<line>, or <file> for the whole file, blamed as it is in the working tree.
--diff REV takes the targets from the lines the working tree changes against REV, blamed as they were at REV.

It prints the anchor and writes it to <out>/anchor.md, beside the full material: blame.txt, history/<file>.patch,
commits/<sha>.txt, and prs/<number>.json. Without gh, or with gh signed out, it still writes the git part and says the
pull requests were skipped.
"""
import argparse
import concurrent.futures
import dataclasses
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

UNCOMMITTED = "0" * 40
TARGET = re.compile(r"^(.+?):(\d+)(?:-(\d+))?$")
HUNK = re.compile(r"^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@")
BLAME_LINE = re.compile(r"^([0-9a-f]{40}) \d+ \d+")
PR_IN_MESSAGE = re.compile(r"\(#(\d+)\)|\bMerge pull request #(\d+)|/pull/(\d+)\b")
ISSUE_CLOSED = re.compile(r"\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+#(\d+)", re.I)
TICKET = re.compile(r"\b([A-Z][A-Z0-9]{1,9})-(\d+)\b")
NOT_TICKETS = frozenset({"AES", "CVE", "ES", "HTTP", "ISO", "MD", "RFC", "RSA", "SHA", "SSL", "TLS", "UTF", "WCAG"})
PR_FIELDS = "number,title,url,state,author,createdAt,mergedAt,labels,body,closingIssuesReferences,comments,reviews"
GIT = ["git", "-c", "color.ui=false", "-c", "core.quotePath=false"]
GH_ENV = {**os.environ, "GH_PROMPT_DISABLED": "1", "GH_NO_UPDATE_NOTIFIER": "1", "NO_COLOR": "1"}
WORKERS = 8


class Failure(Exception):
    pass


@dataclasses.dataclass
class Target:
    path: str
    ranges: "list | None"
    new: bool = False

    def label(self, brief=False):
        if self.ranges is None or self.new:
            return self.path
        if not self.ranges:
            return f"{self.path} (lines added only)"
        if brief and len(self.ranges) > 4:
            lines = sum(e - s + 1 for s, e in self.ranges)
            return f"{self.path} ({len(self.ranges)} ranges, {lines} lines)"
        return self.path + ":" + ",".join(f"{s}-{e}" if s != e else str(s) for s, e in self.ranges)


@dataclasses.dataclass
class Commit:
    sha: str
    author: str
    email: str
    date: str
    iso: str
    timestamp: int
    parents: str
    message: str
    files: str
    prs: set = dataclasses.field(default_factory=set)
    tickets: set = dataclasses.field(default_factory=set)
    blamed: int = 0

    @property
    def short(self):
        return self.sha[:7]

    @property
    def subject(self):
        return self.message.split("\n", 1)[0]


def git(root, *args):
    out = subprocess.run([*GIT, *args], cwd=root, capture_output=True, text=True, errors="replace")
    if out.returncode:
        raise Failure(f"git {args[0]}: {(out.stderr or out.stdout).strip()}")
    return out.stdout


def gh(root, *args):
    out = subprocess.run(["gh", *args], cwd=root, capture_output=True, text=True, errors="replace", env=GH_ENV)
    return out.returncode, out.stdout, (out.stderr or out.stdout).strip()


def one_line(text, width):
    text = " ".join(text.split())
    return text if len(text) <= width else text[:width - 3].rstrip() + "..."


def repo_root(start):
    try:
        return Path(git(start, "rev-parse", "--show-toplevel").strip())
    except Failure as e:
        raise Failure(f"{start} is not inside a git repository ({e})") from None


def explicit_targets(texts):
    parsed = []
    for text in texts:
        m = TARGET.match(text)
        if m and not Path(text).exists():
            path, span = Path(m[1]), (int(m[2]), int(m[3] or m[2]))
        else:
            path, span = Path(text), None
        if span and not 0 < span[0] <= span[1]:
            raise Failure(f"{text}: the range must be <start>-<end> with 1 <= start <= end")
        parsed.append((text, path.resolve(), span))
    roots = {repo_root(path.parent if path.parent.is_dir() else Path.cwd()) for _, path, _ in parsed}
    if len(roots) > 1:
        raise Failure(f"the targets span several repositories: {', '.join(sorted(map(str, roots)))}")
    root = roots.pop().resolve()
    targets = {}
    for text, path, span in parsed:
        try:
            rel = path.relative_to(root).as_posix()
        except ValueError:
            raise Failure(f"{text} is outside the repository {root}") from None
        target = targets.setdefault(rel, Target(rel, []))
        if span is None or target.ranges is None:
            target.ranges = None
        else:
            target.ranges.append(span)
    return root, list(targets.values())


def diff_targets(root, rev):
    text = git(root, "diff", "-U0", "-M", "--no-ext-diff", "--src-prefix=a/", "--dst-prefix=b/", rev, "--")
    targets, current, old = {}, None, None
    for line in text.splitlines():
        if line.startswith("--- "):
            old, current = line[4:], None
        elif line.startswith("+++ "):
            if old == "/dev/null":
                path = line[4:].removeprefix("b/")
                targets[path] = Target(path, [], new=True)
            elif old is not None:
                current = old.removeprefix("a/")
                targets.setdefault(current, Target(current, []))
        elif current and (m := HUNK.match(line)):
            start, count = int(m[1]), int(m[2] if m[2] is not None else 1)
            if count:
                targets[current].ranges.append((start, start + count - 1))
    if not targets:
        raise Failure(f"the working tree has no changes against {rev}")
    return list(targets.values())


def blame(root, target, rev):
    if target.new or target.ranges == []:
        return {}, ""
    spec = [f"-L{s},{e}" for s, e in target.ranges or []]
    at = [rev] if rev else []
    try:
        porcelain = git(root, "blame", "--porcelain", *spec, *at, "--", target.path)
        human = git(root, "blame", *spec, *at, "--", target.path)
    except Failure as e:
        raise Failure(f"{target.label()}: {e}") from None
    counts = {}
    for line in porcelain.splitlines():
        if m := BLAME_LINE.match(line):
            counts[m[1]] = counts.get(m[1], 0) + 1
    return counts, human


def history(root, target, rev, limit):
    if target.new:
        return [], ""
    at = [rev] if rev else []
    shas = git(root, "log", "--follow", f"-n{limit}", "--format=%H", *at, "--", target.path).split()
    patch = git(root, "log", "--follow", "-p", "-M", "--no-ext-diff", "--format=fuller", *at, "--", target.path)
    return shas, patch


def read_commits(root, shas):
    if not shas:
        return {}
    fmt = "%x1e%H%x1f%an%x1f%ae%x1f%as%x1f%aI%x1f%ct%x1f%P%x1f%B%x1f"
    text = git(root, "log", "--no-walk=unsorted", "-M", "--name-status", f"--format={fmt}", *shas)
    commits = {}
    for record in text.split("\x1e")[1:]:
        sha, author, email, date, iso, timestamp, parents, message, files = record.split("\x1f")
        commit = Commit(sha, author, email, date, iso, int(timestamp), parents, message.strip(), files.strip())
        commit.prs = {int(n) for groups in PR_IN_MESSAGE.findall(commit.message) for n in groups if n}
        commit.tickets = tickets_in(commit.message)
        commits[sha] = commit
    return commits


def tickets_in(text):
    found = {f"{p}-{n}" for p, n in TICKET.findall(text) if p not in NOT_TICKETS}
    return found | {f"#{n}" for n in ISSUE_CLOSED.findall(text)}


def gh_unavailable(root):
    if not shutil.which("gh"):
        return "gh is not installed"
    if gh(root, "auth", "status")[0]:
        return "gh is not signed in (gh auth status failed)"
    return None


def fetch_pull_requests(root, commits):
    errors = []
    unlabeled = [c for c in commits.values() if not c.prs]
    with concurrent.futures.ThreadPoolExecutor(WORKERS) as pool:
        lookups = pool.map(lambda c: gh(root, "api", f"repos/{{owner}}/{{repo}}/commits/{c.sha}/pulls"), unlabeled)
        for commit, (code, out, err) in zip(unlabeled, lookups):
            if code:
                errors.append(f"commit {commit.short}: {err}")
                continue
            try:
                commit.prs = {pr["number"] for pr in json.loads(out)}
            except (ValueError, KeyError, TypeError) as e:
                errors.append(f"commit {commit.short}: unreadable reply ({e})")
        numbers = sorted({n for c in commits.values() for n in c.prs})
        views = pool.map(lambda n: gh(root, "pr", "view", str(n), "--json", PR_FIELDS), numbers)
        prs = {}
        for number, (code, out, err) in zip(numbers, views):
            if code:
                errors.append(f"#{number}: {err}")
                continue
            try:
                prs[number] = json.loads(out)
            except ValueError as e:
                errors.append(f"#{number}: unreadable reply ({e})")
    return prs, errors


def first_body_line(body):
    for line in (body or "").splitlines():
        line = line.strip()
        if line and not line.startswith(("#", "<!--", "---")):
            return line
    return ""


def describe_pr(pr, commits):
    author = (pr.get("author") or {}).get("login") or "unknown"
    when = f"merged {pr['mergedAt'][:10]}" if pr.get("mergedAt") else f"{(pr.get('state') or 'open').lower()}"
    comments, reviews = len(pr.get("comments") or []), len(pr.get("reviews") or [])
    parts = [f"#{pr['number']} {one_line(pr.get('title', ''), 80)}", f"{author}, {when}",
             f"{comments} comment{'s' * (comments != 1)}, {reviews} review{'s' * (reviews != 1)}"]
    closes = [f"#{i['number']}" for i in pr.get("closingIssuesReferences") or [] if i.get("number")]
    if closes:
        parts.append("closes " + ", ".join(closes))
    shas = [c.short for c in commits if pr["number"] in c.prs]
    if shas:
        parts.append("from " + ", ".join(shas))
    line = "- " + " - ".join(parts)
    body = first_body_line(pr.get("body"))
    return line + (f': "{one_line(body, 100)}"' if body else "")


def default_out(root, targets, rev, limit):
    key = json.dumps([str(root), rev, [t.label() for t in targets], limit])
    return Path(tempfile.gettempdir()) / f"why-anchor-{hashlib.sha1(key.encode()).hexdigest()[:10]}"


def fresh(out):
    if out.exists():
        if not out.is_dir() or (any(out.iterdir()) and not (out / "anchor.md").is_file()):
            raise Failure(f"{out} exists and is not an earlier anchor folder; pass another --out")
        shutil.rmtree(out)
    out.mkdir(parents=True)


def slug(path):
    return path.replace("/", "__") + ".patch"


def render(root, head, rev, targets, blames, commits, prs, gh_note, errors, out):
    lines = ["### Targets", ""]
    lines.append(f"Repository {root}, " + (f"blamed at {rev} ({head})" if rev else f"working tree on {head}") + ".")
    for target in targets:
        counts = blames[target.path]
        if target.new:
            lines.append(f"- {target.path} - new in this change, no history")
            continue
        touched = sorted(counts.items(), key=lambda kv: (-kv[1], kv[0]))
        who = ", ".join(f"{'uncommitted' if sha == UNCOMMITTED else sha[:7]} ({n} line{'s' * (n != 1)})"
                        for sha, n in touched)
        lines.append(f"- {target.label(brief=True)}" + (f" - last touched by {who}" if who else ""))

    ordered = sorted(commits.values(), key=lambda c: (-c.timestamp, c.sha))
    lines += ["", "### Commits", "", "Newest first; [blame] marks the commits that last touched the target lines."]
    for c in ordered:
        pr = " ".join(f"#{n}" for n in sorted(c.prs)) or "no PR"
        mark = f" [blame: {c.blamed} line{'s' * (c.blamed != 1)}]" if c.blamed else ""
        lines.append(f"- {c.short} {c.date} {c.author}, {pr}: {one_line(c.subject, 90)}{mark}")
    if not ordered:
        lines.append("- none")

    lines += ["", "### Pull requests", ""]
    numbers = sorted({n for c in ordered for n in c.prs})
    if gh_note:
        found = ", ".join(f"#{n}" for n in numbers) or "none"
        lines.append(f"Skipped: {gh_note}. PR numbers in the commit messages: {found}.")
    else:
        lines += [describe_pr(prs[n], ordered) for n in numbers if n in prs] or ["None found for these commits."]
        if errors:
            lines.append(f"gh failed on {len(errors)} call{'s' * (len(errors) != 1)}, first: {one_line(errors[0], 140)}"
                         f" (all in {out / 'gh-errors.txt'})")

    found = {}
    for c in ordered:
        for ticket in c.tickets:
            found.setdefault(ticket, []).append(c.short)
    for number, pr in sorted(prs.items()):
        for ticket in tickets_in(f"{pr.get('title', '')}\n{pr.get('body') or ''}") | {
                f"#{i['number']}" for i in pr.get("closingIssuesReferences") or [] if i.get("number")}:
            found.setdefault(ticket, []).append(f"#{number}")
    lines += ["", "### Tickets", ""]
    lines.append(", ".join(f"{t} ({', '.join(dict.fromkeys(where))})" for t, where in sorted(found.items()))
                 or "None found in the commit messages or PR bodies.")

    lines += ["", "### Full material", "", f"In {out}:",
              "- anchor.md - this anchor",
              "- blame.txt - git blame of every target",
              *(f"- history/{slug(t.path)} - git log --follow -p of {t.path}" for t in targets if not t.new),
              "- commits/<sha>.txt - each commit's full message and changed files"]
    if prs:
        lines.append("- prs/<number>.json - gh pr view with body, comments, and reviews")
    return "\n".join(lines) + "\n"


def write_commit(out, c):
    head = [f"commit {c.sha}", f"Author: {c.author} <{c.email}>", f"Date:   {c.iso}"]
    if c.parents:
        head.append(f"Parents: {c.parents}")
    if c.prs:
        head.append("PRs: " + ", ".join(f"#{n}" for n in sorted(c.prs)))
    body = "\n".join(head) + "\n\n" + c.message + "\n"
    if c.files:
        body += "\nChanged files:\n" + c.files + "\n"
    (out / "commits" / f"{c.sha}.txt").write_text(body)


def main(argv=None):
    parser = argparse.ArgumentParser(prog="anchor.py", description=__doc__.split("\n\n")[0],
                                     formatter_class=argparse.RawDescriptionHelpFormatter,
                                     epilog=__doc__.split("\n\n", 2)[2])
    parser.add_argument("targets", nargs="*", metavar="TARGET")
    parser.add_argument("--diff", metavar="REV", help="take the targets from the working tree's changes against REV")
    parser.add_argument("--commits", type=int, default=20, metavar="N", help="recent commits per file (default 20)")
    parser.add_argument("--out", type=Path, metavar="DIR", help="where the material goes (default a temp folder)")
    args = parser.parse_args(argv)
    if bool(args.targets) == bool(args.diff):
        parser.error("give one or more TARGETs, or --diff REV")
    if args.commits < 1:
        parser.error("--commits must be at least 1")
    try:
        if args.diff:
            root = repo_root(Path.cwd()).resolve()
            targets = diff_targets(root, args.diff)
        else:
            root, targets = explicit_targets(args.targets)
        rev = args.diff
        head = git(root, "rev-parse", "--short", rev or "HEAD").strip()

        blames, recent, patches = {}, [], {}
        for target in targets:
            counts, blame_text = blame(root, target, rev)
            shas, patches[target.path] = history(root, target, rev, args.commits)
            blames[target.path] = (counts, blame_text)
            recent += shas
        touched = {sha for counts, _ in blames.values() for sha in counts if sha != UNCOMMITTED}
        commits = read_commits(root, list(dict.fromkeys([*recent, *sorted(touched)])))
        for counts, _ in blames.values():
            for sha, n in counts.items():
                if sha in commits:
                    commits[sha].blamed += n

        gh_note = gh_unavailable(root)
        prs, errors = ({}, []) if gh_note else fetch_pull_requests(root, commits)

        out = (args.out or default_out(root, targets, rev, args.commits)).resolve()
        fresh(out)
        (out / "commits").mkdir()
        (out / "history").mkdir()
        (out / "blame.txt").write_text("".join(
            f"== {t.label()} ==\n{text or '(nothing to blame)'}\n" for t in targets for text in [blames[t.path][1]]))
        for target in targets:
            if not target.new:
                (out / "history" / slug(target.path)).write_text(patches[target.path])
        for commit in commits.values():
            write_commit(out, commit)
        if prs:
            (out / "prs").mkdir()
            for number, pr in prs.items():
                (out / "prs" / f"{number}.json").write_text(json.dumps(pr, indent=2, ensure_ascii=False) + "\n")
        if errors:
            (out / "gh-errors.txt").write_text("\n".join(errors) + "\n")
        anchor = render(root, head, rev, targets, {p: c for p, (c, _) in blames.items()}, commits, prs, gh_note,
                        errors, out)
        (out / "anchor.md").write_text(anchor)
    except Failure as e:
        sys.exit(f"anchor: {e}")
    print(anchor, end="")


if __name__ == "__main__":
    main()
