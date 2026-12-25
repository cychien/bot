#!/usr/bin/env python3
"""gh on a bot's machine: GitHub's REST API through Bucky's gateway, which holds the GitHub App and mints a token for
one repository per call, so no GitHub token is ever on the machine. The gateway serves only `repos/<owner>/<repo>/...`,
and the real gh cannot be pointed there (most of its commands use GraphQL), so this answers the calls a coding bot makes:

  gh api repos/<owner>/<repo>/<path> [-X METHOD] [-H 'Name: value']... [-f key=value | -F key=value]... [--input FILE]
  gh pr diff <number> [-R owner/repo]
  gh pr view <number> [-R owner/repo] [--json field,...]
  gh pr checks <number> [-R owner/repo]
  gh run view <run> | --job <job> [--log-failed | --log] [-R owner/repo]

Without -R the repository is the current folder's origin. Coding invokes this file directly.
The uninstall command retires the launcher from older releases.
"""
import datetime
import json
import os
import pathlib
import re
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request

MARK = "# the Coding ability's gh"
REPO_PATH = re.compile(r"^/?(repos/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+(?:/[^?#]*)?)(\?.*)?$")
ORIGIN = re.compile(r"(?:github\.com[:/]|/git/)([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+?)(?:\.git)?/?$")
REFUSED = ("gh on this bot reaches GitHub through Bucky's gateway, which serves only REST calls under "
           "repos/<owner>/<repo>/. Use `gh api repos/<owner>/<repo>/...`, `gh pr diff|view|checks <number>`, or "
           "`gh run view <run> --log-failed`.")
VIEW_FIELDS = {
    "number": lambda p: p["number"],
    "title": lambda p: p["title"],
    "state": lambda p: "MERGED" if p.get("merged_at") else p["state"].upper(),
    "body": lambda p: p.get("body") or "",
    "url": lambda p: p["html_url"],
    "author": lambda p: {"login": p["user"]["login"]},
    "headRefName": lambda p: p["head"]["ref"],
    "baseRefName": lambda p: p["base"]["ref"],
    "isDraft": lambda p: p.get("draft", False),
    "mergedAt": lambda p: p.get("merged_at"),
}


FAILED = {"failure", "timed_out", "startup_failure", "cancelled", "action_required", "stale"}
CHECK_RUN = {"success": "pass", "neutral": "pass", "skipped": "skipping", "cancelled": "cancel"}
COMMIT_STATUS = {"success": "pass", "pending": "pending"}
STAMP = re.compile(r"^\ufeff?(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)\S*Z ?")
COLOUR = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")
LOG_CHARS = 24_000
LINE_CHARS = 500


class Refused(Exception):
    pass


def launcher():
    return pathlib.Path.home() / ".local" / "bin" / "gh"


def install():
    path = launcher()
    if path.exists() and MARK not in path.read_text(errors="replace"):
        raise Refused(f"{path} is not ours; move it away to let the Coding ability's gh take its place")
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(f"#!/bin/sh\n{MARK}\nexec python3 {json.dumps(str(pathlib.Path(__file__).resolve()))} \"$@\"\n")
    path.chmod(0o755)
    print(f"gh: {path} reaches GitHub through the gateway")


def uninstall():
    path = launcher()
    if not path.is_symlink() and path.is_file() and path.stat().st_size < 4096 and MARK in path.read_text(errors="replace"):
        path.unlink()
        print(f"gh: {path} removed")


def call(method, path, accept="application/vnd.github+json", headers=(), body=None):
    gateway, token = os.environ.get("BOT_GATEWAY_URL"), os.environ.get("BOT_TOKEN")
    if not gateway or not token:
        raise Refused("BOT_GATEWAY_URL and BOT_TOKEN are not set: this is not a bot's shell")
    request = urllib.request.Request(f"{gateway.rstrip('/')}/github/api/{path}", data=body, method=method)
    request.add_header("authorization", f"Bearer {token}")
    request.add_header("user-agent", "bucky-coding")
    request.add_header("accept", accept)
    for name, value in headers:
        request.add_header(name, value)
    if body is not None and not any(name.lower() == "content-type" for name, _ in headers):
        request.add_header("content-type", "application/json")
    try:
        with urllib.request.urlopen(request, timeout=60) as response:
            return response.read()
    except urllib.error.HTTPError as e:
        text = e.read().decode(errors="replace")
        try:
            problem = json.loads(text)
            message = problem.get("message") or problem.get("title")
            if isinstance(message, str) and message:
                text = message
        except (ValueError, AttributeError):
            pass
        raise Refused(f"HTTP {e.code}: {text.strip()} ({method} {path})") from None


def typed(value):
    if value in ("true", "false"):
        return value == "true"
    if value == "null":
        return None
    return int(value) if re.fullmatch(r"-?\d+", value) else value


def api(args):
    method, headers, fields, raw, endpoint = None, [], {}, None, None
    it = iter(args)
    for arg in it:
        if arg in ("-X", "--method"):
            method = next(it).upper()
        elif arg in ("-H", "--header"):
            name, _, value = next(it).partition(":")
            headers.append((name.strip(), value.strip()))
        elif arg in ("-f", "--raw-field", "-F", "--field"):
            key, _, value = next(it).partition("=")
            fields[key] = value if arg in ("-f", "--raw-field") else typed(value)
        elif arg == "--input":
            name = next(it)
            raw = sys.stdin.buffer.read() if name == "-" else pathlib.Path(name).read_bytes()
        elif arg.startswith("-"):
            raise Refused(f"gh api {arg} is not supported here")
        elif endpoint is None:
            endpoint = arg
        else:
            raise Refused(f"unexpected argument {arg}")
    found = REPO_PATH.match(endpoint or "")
    if not found:
        raise Refused(REFUSED)
    path, query = found.group(1), found.group(2) or ""
    method = method or ("POST" if fields or raw is not None else "GET")
    if method in ("GET", "HEAD") and fields:
        query = (query + "&" if query else "?") + urllib.parse.urlencode(fields)
        fields = {}
    body = raw if raw is not None else (json.dumps(fields).encode() if fields else None)
    accept = next((value for name, value in headers if name.lower() == "accept"), "application/vnd.github+json")
    out = call(method, path + query, accept, [h for h in headers if h[0].lower() != "accept"], body)
    sys.stdout.buffer.write(out)
    if out and not out.endswith(b"\n"):
        sys.stdout.write("\n")


def repo_of(flag):
    if flag:
        if not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", flag):
            raise Refused(f"-R takes owner/repo, not {flag}")
        return flag
    origin = subprocess.run(["git", "remote", "get-url", "origin"], capture_output=True, text=True)
    found = ORIGIN.search(origin.stdout.strip()) if origin.returncode == 0 else None
    if not found:
        raise Refused("this folder has no GitHub origin; pass -R owner/repo")
    return f"{found[1]}/{found[2]}"


def pages(path, key):
    found = []
    for page in range(1, 11):
        items = json.loads(call("GET", f"{path}{'&' if '?' in path else '?'}per_page=100&page={page}"))[key]
        found += items
        if len(items) < 100:
            break
    return found


def checks(repo, number):
    head = json.loads(call("GET", f"repos/{repo}/pulls/{number}"))["head"]["sha"]
    rows = []
    for run in pages(f"repos/{repo}/commits/{head}/check-runs?filter=latest", "check_runs"):
        state = CHECK_RUN.get(run["conclusion"], "fail") if run["status"] == "completed" else "pending"
        rows.append((state, run["name"], run.get("details_url") or run["html_url"], (run.get("output") or {}).get("title")))
    for status in json.loads(call("GET", f"repos/{repo}/commits/{head}/status?per_page=100"))["statuses"]:
        rows.append((COMMIT_STATUS.get(status["state"], "fail"), status["context"], status.get("target_url"), status.get("description")))
    order = ("fail", "cancel", "pending", "pass", "skipping")
    for row in sorted(rows, key=lambda row: order.index(row[0])):
        print("\t".join(cell or "" for cell in row).rstrip())
    if not rows:
        print(f"no checks reported on {head}")


def second(time):
    return datetime.datetime.fromisoformat(time.replace("Z", "+00:00")).astimezone(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S")


def log_lines(log):
    at, lines = "", []
    for line in log.splitlines():
        stamp = STAMP.match(line)
        at = stamp[1] if stamp else at
        lines.append((at, COLOUR.sub("", line[stamp.end():] if stamp else line)))
    return lines


def failed_part(lines, steps):
    """What each failed step printed, up to the last error it reported: steps are timed to the second, so the lines of
    the next one can follow."""
    parts = []
    for step in steps:
        if step["conclusion"] not in FAILED or not step.get("started_at") or not step.get("completed_at"):
            continue
        start, end = second(step["started_at"]), second(step["completed_at"])
        said = [text for at, text in lines if start <= at <= end]
        last = max((i for i, text in enumerate(said) if text.startswith("##[error]")), default=len(said) - 1)
        parts.append((step["name"], said[:last + 1]))
    return parts or [("", [text for _, text in lines])]


def tail(lines, limit):
    kept = []
    for line in reversed(lines):
        line = line[:LINE_CHARS]
        limit -= len(line) + 1
        if limit < 0:
            break
        kept.append(line)
    return kept[::-1]


def print_failure(repo, job, limit):
    print(f"{job['name']} · {job['conclusion']}\n{job['html_url']}")
    try:
        lines = log_lines(call("GET", f"repos/{repo}/actions/jobs/{job['id']}/logs").decode(errors="replace"))
    except Refused as e:
        notes = json.loads(call("GET", f"repos/{repo}/check-runs/{job['id']}/annotations"))
        print("\n".join(note["message"] for note in notes) or f"No log: {e}")
        return
    parts = failed_part(lines, job.get("steps") or [])
    for name, said in parts:
        kept = tail(said, limit // len(parts))
        print(f"\n--- {name or 'log'}")
        if len(kept) < len(said):
            print(f"[{len(said) - len(kept)} earlier lines: gh run view --job {job['id']} --log]")
        print("\n".join(kept))


def run(args):
    if args[:1] != ["view"]:
        raise Refused(REFUSED)
    number, job, repo, log = None, None, None, None
    it = iter(args[1:])
    for arg in it:
        if arg in ("-R", "--repo"):
            repo = next(it)
        elif arg in ("-j", "--job"):
            job = next(it)
        elif arg in ("--log", "--log-failed"):
            log = arg
        elif arg.isdigit() and number is None:
            number = arg
        else:
            raise Refused(f"gh run view {arg} is not supported here")
    if not (job or number or "").isdigit():
        raise Refused("gh run view needs the run's id, or --job with the job's")
    repo = repo_of(repo)
    jobs = [json.loads(call("GET", f"repos/{repo}/actions/jobs/{job}"))] if job else pages(f"repos/{repo}/actions/runs/{number}/jobs?filter=latest", "jobs")
    if log is None:
        for one in jobs:
            print("\t".join((one["conclusion"] or one["status"], one["name"], one["html_url"])))
        return
    if log == "--log":
        for one in jobs:
            for _, text in log_lines(call("GET", f"repos/{repo}/actions/jobs/{one['id']}/logs").decode(errors="replace")):
                print(text)
        return
    failed = [one for one in jobs if one["conclusion"] in FAILED]
    for i, one in enumerate(failed):
        print("\n" * bool(i), end="")
        print_failure(repo, one, LOG_CHARS // len(failed))
    if not failed:
        print("no failed job")


def pr(args):
    if not args or args[0] not in ("diff", "view", "checks"):
        raise Refused(REFUSED)
    command, number, repo, fields = args[0], None, None, None
    it = iter(args[1:])
    for arg in it:
        if arg in ("-R", "--repo"):
            repo = next(it)
        elif arg == "--json":
            fields = next(it).split(",")
        elif re.fullmatch(r"#?\d+", arg) and number is None:
            number = arg.lstrip("#")
        else:
            raise Refused(f"gh pr {command} {arg} is not supported here; name the pull request by its number")
    if number is None:
        raise Refused(f"gh pr {command} needs the pull request's number")
    if command == "checks":
        return checks(repo_of(repo), number)
    path = f"repos/{repo_of(repo)}/pulls/{number}"
    if command == "diff":
        sys.stdout.buffer.write(call("GET", path, accept="application/vnd.github.diff"))
        return
    pull = json.loads(call("GET", path))
    if fields:
        unknown = [f for f in fields if f not in VIEW_FIELDS]
        if unknown:
            raise Refused(f"--json {', '.join(unknown)} is not available here; use any of {', '.join(VIEW_FIELDS)}")
        print(json.dumps({f: VIEW_FIELDS[f](pull) for f in fields}, indent=2))
        return
    print(f"{pull['title']} #{pull['number']}\n{VIEW_FIELDS['state'](pull)} · {pull['user']['login']} wants to merge "
          f"{pull['head']['ref']} into {pull['base']['ref']}\n\n{pull.get('body') or ''}\n\n{pull['html_url']}")


def main(argv):
    try:
        if argv in (["--help"], ["-h"]):
            print(__doc__.strip())
            return 0
        if argv in (["install"], ["uninstall"]):
            install() if argv[0] == "install" else uninstall()
        elif argv[:1] == ["api"]:
            api(argv[1:])
        elif argv[:1] == ["pr"]:
            pr(argv[1:])
        elif argv[:1] == ["run"]:
            run(argv[1:])
        else:
            raise Refused(REFUSED)
    except (Refused, StopIteration) as e:
        print(f"gh: {e or 'a flag is missing its value'}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
