#!/usr/bin/env python3
"""Test whether a skill's description makes agents load it, over many fresh agent sessions.

usage: trigger.py --skill <skill folder> --queries <file.json> --out <dir>
                  [--runs 3] [--agent claude|codex] [--model <id>] [--jobs 4] [--max-turns 10] [--timeout 600]

The queries file is a JSON list of {"query": "<what a user would type>", "trigger": true|false}.
Each query runs --runs times, --jobs at a time, as a fresh non-interactive session (claude -p or
codex exec) in a private copy of the current project: a standalone clone of a snapshot of the
working tree, uncommitted files included, at /tmp/<random>/<project name>, or an empty directory
outside a git repo. Each copy holds exactly the --skill folder at .agents/skills/<name>, linked
from .claude/skills/<name>, and user-level installs of that name are hidden, so the description
under test is the only one any run sees. Runs stay out of the caller's autonomous run.

A run counts as loading the skill when it calls the Skill tool with its name or successfully
reads an installed copy of its SKILL.md, with the Read tool or a shell command. It stops as soon
as that happens; otherwise it ends at --max-turns (claude) or --timeout.

Prints one row per query: whether it should trigger, how many runs loaded the skill, and pass
(every run as expected), flaky (some), or FAIL (none), then totals. Writes each run's transcript
to <out>/q<query>-r<run>.jsonl and every detail to <out>/results.json. Exits 0 only when every
query passes and no run failed.
"""
import argparse
import json
import os
import re
import secrets
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor

ARTIFACTS = ["__pycache__", "*.pyc", "node_modules", ".DS_Store", ".pytest_cache", ".venv"]
BOUNDARY_ENV = "AUTORUN_BOUNDARY_PID"
LIVE = set()
LIVE_LOCK = threading.Lock()


def git(cwd, *args, env=None, check=True):
    r = subprocess.run(["git", "-C", cwd, *args], capture_output=True, text=True, env=env)
    if check and r.returncode != 0:
        raise RuntimeError(f"git {' '.join(args)}: {r.stderr.strip()}")
    return r.stdout.strip()


def snapshot_tree(cwd):
    """Tree of the working directory as `git add -A` would see it, without touching the real index."""
    with tempfile.TemporaryDirectory() as tmp:
        index = os.path.join(tmp, "index")
        real = os.path.join(cwd, git(cwd, "rev-parse", "--git-path", "index"))
        if os.path.exists(real):
            shutil.copy(real, index)
        env = {**os.environ, "GIT_INDEX_FILE": index}
        excludes = [f":(exclude,glob)**/{p}" for p in ARTIFACTS] + [f":(exclude,glob)**/{p}/**" for p in ARTIFACTS]
        git(cwd, "add", "-A", "--", ".", *excludes, env=env)
        return git(cwd, "write-tree", env=env)


def skill_loads(events, agent, name):
    """Each Skill call naming `name` and each successful read of an installed copy of its SKILL.md."""
    tail = r"\.(?:agents|claude)/skills/" + re.escape(name) + r"/SKILL\.md"
    read_path = re.compile(r"(?:^|/)" + tail + "$")
    shell_path = re.compile(r"[^\s'\"`;|&<>()]*" + tail)
    loads = []
    if agent == "codex":
        for e in events:
            item = e.get("item") or {}
            if e.get("type") == "item.completed" and item.get("type") == "command_execution" and item.get("exit_code") == 0:
                loads += [{"via": "shell", "path": p} for p in shell_path.findall(item.get("command", ""))]
        return loads
    calls = {}
    for e in events:
        content = (e.get("message") or {}).get("content")
        for c in content if isinstance(content, list) else []:
            if not isinstance(c, dict):
                continue
            if c.get("type") == "tool_use":
                calls[c.get("id")] = c
            elif c.get("type") == "tool_result" and not c.get("is_error") and c.get("tool_use_id") in calls:
                call = calls.pop(c["tool_use_id"])
                tool, args = call.get("name"), call.get("input") or {}
                if tool == "Skill" and str(args.get("skill", "")).split(":")[-1] == name:
                    loads.append({"via": "skill", "path": None})
                elif tool == "Read" and read_path.search(str(args.get("file_path", ""))):
                    loads.append({"via": "read", "path": args["file_path"]})
                elif tool == "Bash":
                    loads += [{"via": "shell", "path": p} for p in shell_path.findall(str(args.get("command", "")))]
    return loads


def run_error(agent, events, code, stderr_path):
    """Why a run that did not load the skill failed, or None when it simply finished without it."""
    if agent == "claude":
        final = next((e for e in reversed(events) if e.get("type") == "result"), None)
        if final and (not final.get("is_error") or final.get("subtype") == "error_max_turns"):
            return None
        reason = final and (final.get("result") or final.get("subtype"))
    else:
        failure = next((e for e in reversed(events) if e.get("type") in ("error", "turn.failed")), None)
        if failure is None and any(e.get("type") == "turn.completed" for e in events):
            return None
        reason = failure and json.dumps(failure.get("error") or failure.get("message") or failure)
    if reason:
        return reason
    with open(stderr_path, errors="ignore") as f:
        lines = [line for line in f.read().splitlines() if line.strip()][-5:]
    return "\n".join(lines) or f"exit code {code}"


def read_skill(skill_dir):
    path = os.path.join(skill_dir, "SKILL.md")
    if not os.path.isfile(path):
        sys.exit(f"{path} not found; --skill takes the skill's folder")
    with open(path) as f:
        text = f.read()
    head = text.split("\n---", 1)[0] if text.startswith("---") else ""
    name = re.search(r"(?m)^name:\s*['\"]?([^'\"\s]+)", head)
    if not name:
        sys.exit(f"{path} has no name in its frontmatter")
    if re.search(r"(?m)^disable-model-invocation:\s*['\"]?true", head):
        sys.exit(f"{name.group(1)} sets disable-model-invocation: true, so no agent loads it on its own; the trigger test does not apply")
    return name.group(1)


def read_queries(path):
    with open(path) as f:
        queries = json.load(f)
    if not isinstance(queries, list) or not queries:
        sys.exit(f"{path}: expected a non-empty JSON list of {{\"query\": ..., \"trigger\": true|false}}")
    for n, q in enumerate(queries, 1):
        if not isinstance(q, dict) or not isinstance(q.get("query"), str) or not q["query"].strip() or not isinstance(q.get("trigger"), bool):
            sys.exit(f"{path}: item {n} needs a non-empty string \"query\" and a boolean \"trigger\"")
    return queries


def remove(path):
    if os.path.islink(path) or os.path.isfile(path):
        os.unlink(path)
    elif os.path.isdir(path):
        shutil.rmtree(path)


def install(skill_dir, project, name):
    agents_copy = os.path.join(project, ".agents", "skills", name)
    remove(agents_copy)
    shutil.copytree(skill_dir, agents_copy, symlinks=True, ignore=shutil.ignore_patterns(*ARTIFACTS))
    link = os.path.join(project, ".claude", "skills", name)
    if os.path.realpath(link) != os.path.realpath(agents_copy):
        remove(link)
        os.makedirs(os.path.dirname(link), exist_ok=True)
        os.symlink(os.path.join("..", "..", ".agents", "skills", name), link)


def build_template(root, source, skill_dir, name):
    """The project every run copies: the source's current state with the skill under test installed."""
    template = os.path.join(root, "template")
    if git(source, "rev-parse", "--is-inside-work-tree", check=False) != "true":
        os.makedirs(template)
        install(skill_dir, template, name)
        return template, False, os.path.basename(source)
    repo = git(source, "rev-parse", "--show-toplevel")
    tree = snapshot_tree(repo)
    parent = git(repo, "rev-parse", "--verify", "-q", "HEAD", check=False)
    if parent and git(repo, "rev-parse", "HEAD^{tree}") == tree:
        base = parent
    else:
        base = git(repo, "commit-tree", tree, *(["-p", parent] if parent else []), "-m", "WIP")
    branch = git(repo, "branch", "--show-current", check=False) or "main"
    git(repo, "clone", "-q", "--no-checkout", repo, template)
    git(template, "checkout", "-q", "-B", branch, base)
    install(skill_dir, template, name)
    git(template, "add", "-A", "-f", "--", f".agents/skills/{name}", f".claude/skills/{name}")
    if subprocess.run(["git", "-C", template, "diff", "--cached", "--quiet"]).returncode:
        git(template, "commit", "-q", "-m", f"Update the {name} skill")
    return template, True, os.path.basename(repo)


def build_shadow_home(root, hidden):
    """A HOME whose entries all link to the real one, except ~/.claude/skills without the hidden skill."""
    real = os.path.expanduser("~")
    home = os.path.join(root, os.path.basename(real))
    os.makedirs(os.path.join(home, ".claude", "skills"))
    for entry in os.listdir(real):
        if entry != ".claude":
            os.symlink(os.path.join(real, entry), os.path.join(home, entry))
    real_claude = os.path.join(real, ".claude")
    for entry in os.listdir(real_claude):
        if entry != "skills":
            os.symlink(os.path.join(real_claude, entry), os.path.join(home, ".claude", entry))
    for entry in os.listdir(os.path.join(real_claude, "skills")):
        if entry != hidden:
            os.symlink(os.path.realpath(os.path.join(real_claude, "skills", entry)), os.path.join(home, ".claude", "skills", entry))
    return home


def codex_skill_overrides(hidden):
    """skills.config for codex: the user's own entries plus a disable for each user-level install of the hidden skill."""
    codex_home = os.environ.get("CODEX_HOME", os.path.expanduser("~/.codex"))
    disables = []
    for root in (os.path.expanduser("~/.agents/skills"), os.path.join(codex_home, "skills")):
        skill = os.path.join(root, hidden, "SKILL.md")
        if os.path.exists(skill):
            disables += [{"path": p, "enabled": False} for p in sorted({skill, os.path.realpath(skill)})]
    if not disables:
        return []
    import tomllib

    config = os.path.join(codex_home, "config.toml")
    entries = []
    if os.path.exists(config):
        with open(config, "rb") as f:
            entries = tomllib.load(f).get("skills", {}).get("config", [])
    items = ",".join("{" + ",".join(f"{k}={json.dumps(v)}" for k, v in e.items()) + "}" for e in entries + disables)
    return ["-c", f"skills.config=[{items}]"]


def command(args, work, overrides):
    if args.agent == "claude":
        cmd = ["claude", "-p", "--output-format", "stream-json", "--verbose", "--permission-mode", "bypassPermissions",
               "--max-turns", str(args.max_turns)]
        return cmd + (["--model", args.model] if args.model else [])
    cmd = ["codex", "exec", "--json", "--skip-git-repo-check", "-C", work, "-s", "workspace-write",
           "-c", "sandbox_workspace_write.network_access=true", *overrides]
    return cmd + (["-m", args.model] if args.model else []) + ["-"]


def kill_group(pgid):
    try:
        os.killpg(pgid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass


def make_workspace(ctx):
    root = os.path.join("/tmp", secrets.token_hex(4))
    work = os.path.join(root, ctx["project"])
    os.makedirs(root)
    if ctx["in_git"]:
        git(ctx["template"], "clone", "-q", ctx["template"], work)
        git(work, "remote", "remove", "origin")
    else:
        shutil.copytree(ctx["template"], work, symlinks=True)
    return root, work


def run_one(job, ctx):
    args, name = ctx["args"], ctx["name"]
    stem = os.path.join(ctx["out"], f"q{job['query']}-r{job['run']}")
    record = {"run": job["run"], "transcript": stem + ".jsonl", "stderr": stem + ".stderr"}
    root, work = make_workspace(ctx)
    start = time.time()
    timed_out = threading.Event()
    try:
        with open(record["transcript"], "w") as log, open(record["stderr"], "w") as err:
            proc = subprocess.Popen(command(args, work, ctx["overrides"]), stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                    stderr=err, text=True, cwd=work, env=ctx["env"], start_new_session=True)
            with LIVE_LOCK:
                LIVE.add(proc.pid)
            timer = threading.Timer(args.timeout, lambda: (timed_out.set(), kill_group(proc.pid)))
            timer.start()
            try:
                proc.stdin.write(job["text"])
                proc.stdin.close()
            except BrokenPipeError:
                pass
            events, loads = [], []
            for line in proc.stdout:
                log.write(line)
                try:
                    event = json.loads(line)
                except json.JSONDecodeError:
                    continue
                events.append(event)
                if event.get("type") in ("user", "item.completed"):
                    loads = skill_loads(events, args.agent, name)
                    if loads:
                        break
            timer.cancel()
            kill_group(proc.pid)
            proc.stdout.close()
            code = proc.wait()
            with LIVE_LOCK:
                LIVE.discard(proc.pid)
    finally:
        shutil.rmtree(root, ignore_errors=True)
    record.update(duration_s=round(time.time() - start), loads=loads)
    if loads:
        record["status"] = "loaded"
    elif timed_out.is_set():
        record.update(status="not loaded", timed_out=True)
    else:
        record["error"] = run_error(args.agent, events, code, record["stderr"])
        record["status"] = "error" if record["error"] else "not loaded"
    print(f"q{job['query']} r{job['run']}: {record['status']}", file=sys.stderr, flush=True)
    return record


def verdict(query):
    finished = [r for r in query["runs"] if r["status"] != "error"]
    loaded = sum(r["status"] == "loaded" for r in finished)
    expected = loaded if query["trigger"] else len(finished) - loaded
    query.update(loaded=loaded, finished=len(finished))
    if not finished:
        return "error"
    return "pass" if expected == len(finished) else "FAIL" if expected == 0 else "flaky"


def runs_loaded(results, trigger):
    finished = [r for q in results if q["trigger"] == trigger for r in q["runs"] if r["status"] != "error"]
    return f"{sum(r['status'] == 'loaded' for r in finished)}/{len(finished)}"


def one_line(text, width=90):
    text = " ".join(text.split())
    return text if len(text) <= width else text[: width - 3] + "..."


def main():
    parser = argparse.ArgumentParser(description="Run trigger queries against a skill's description in fresh agent sessions.")
    parser.add_argument("--skill", required=True, help="the skill's folder, holding the SKILL.md whose description is under test")
    parser.add_argument("--queries", required=True, help='JSON list of {"query": ..., "trigger": true|false}')
    parser.add_argument("--out", required=True, help="new folder for the transcripts and results.json")
    parser.add_argument("--runs", type=int, default=3, help="sessions per query")
    parser.add_argument("--agent", choices=("claude", "codex"), default="claude")
    parser.add_argument("--model", help="model id; the agent's default when omitted")
    parser.add_argument("--jobs", type=int, default=4, help="sessions at once")
    parser.add_argument("--max-turns", type=int, default=10, help="turns before a claude session that has not loaded the skill stops")
    parser.add_argument("--timeout", type=int, default=600, help="seconds before a session that has not loaded the skill stops")
    args = parser.parse_args()
    if os.environ.get(BOUNDARY_ENV):
        sys.exit(f"refusing to start inside another isolated run (${BOUNDARY_ENV} is set): trigger sessions nested in one "
                 "multiply its cost and cannot finish within its time. Skip the trigger test and say so in your report.")
    skill_dir = os.path.abspath(args.skill)
    name = read_skill(skill_dir)
    queries = read_queries(args.queries)
    out = os.path.abspath(args.out)
    if os.path.exists(out):
        sys.exit(f"{out} already exists; pick another --out")
    os.makedirs(out)

    setup = os.path.join("/tmp", secrets.token_hex(4))
    os.makedirs(setup)
    try:
        template, in_git, project = build_template(setup, os.getcwd(), skill_dir, name)
        env = {k: v for k, v in os.environ.items() if k != "AUTORUN_RUN"}
        env[BOUNDARY_ENV] = str(os.getpid())
        if args.agent == "claude" and os.path.lexists(os.path.expanduser(f"~/.claude/skills/{name}")):
            env["HOME"] = build_shadow_home(os.path.join(setup, "home"), name)
        ctx = {"args": args, "name": name, "out": out, "template": template, "in_git": in_git, "project": project, "env": env,
               "overrides": codex_skill_overrides(name) if args.agent == "codex" else []}
        jobs = [{"query": q, "run": r, "text": item["query"]} for q, item in enumerate(queries, 1) for r in range(1, args.runs + 1)]
        with ThreadPoolExecutor(max_workers=max(1, args.jobs)) as pool:
            records = list(pool.map(lambda job: run_one(job, ctx), jobs))
    finally:
        with LIVE_LOCK:
            for pid in LIVE:
                kill_group(pid)
        shutil.rmtree(setup, ignore_errors=True)

    results = []
    for q, item in enumerate(queries, 1):
        query = {"n": q, "query": item["query"], "trigger": item["trigger"],
                 "runs": [r for job, r in zip(jobs, records) if job["query"] == q]}
        query["verdict"] = verdict(query)
        results.append(query)
    with open(os.path.join(out, "results.json"), "w") as f:
        json.dump({"skill": name, "skill_dir": skill_dir, "agent": args.agent, "model": args.model, "runs_per_query": args.runs,
                   "max_turns": args.max_turns, "timeout_s": args.timeout, "queries": results}, f, indent=2)

    print(f"{'#':>3}  should  loaded  verdict  query")
    for query in results:
        loaded = f"{query['loaded']}/{query['finished']}"
        print(f"{query['n']:>3}  {'yes' if query['trigger'] else 'no':<6}  {loaded:<6}  {query['verdict']:<7}  {one_line(query['query'])}")
    verdicts = [q["verdict"] for q in results]
    errors = [r for q in results for r in q["runs"] if r["status"] == "error"]
    print(f"\nshould trigger: {runs_loaded(results, True)} runs loaded {name}; should not: {runs_loaded(results, False)} runs loaded it")
    print(f"queries: {verdicts.count('pass')} pass, {verdicts.count('flaky')} flaky, {verdicts.count('FAIL')} FAIL; run errors: {len(errors)}")
    if errors:
        print(f"first error ({errors[0]['transcript']}): {one_line(errors[0]['error'], 200)}")
    print(f"results: {os.path.join(out, 'results.json')}")
    sys.exit(0 if all(v == "pass" for v in verdicts) and not errors else 1)


if __name__ == "__main__":
    main()
