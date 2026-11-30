#!/usr/bin/env python3
"""Check that autonomous runs of a skill ran to the end without the user: one row per salvo run.

usage:
  autonomy.py <salvo out dir> ... [--json <file>]

Each salvo run's workspace is matched to the autorun run started inside it (autorun's state under AUTORUN_HOME, else
~/.agents/autorun). A run passes only when autonomous mode started, the run reached `done`, and it never tried to ask
the user: no question tool call and no final message ending on a question. The row also counts what the run left for
the user and what it decided for them to revisit, which are allowed but worth reading. A run still active when its
agent exited is stopped here, so no experiment leaves an autonomous run behind. Exits 1 when any run fails.
"""
import argparse
import json
import os
import pathlib
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import blind  # noqa: E402

QUESTION_TOOLS = {"AskUserQuestion", "request_user_input", "AskQuestion", "ask_user"}
ENDS_ON_QUESTION = re.compile(r"[?？]\s*(?:\*+|`+)?\s*$")


def autorun_home():
    return pathlib.Path(os.environ.get("AUTORUN_HOME") or pathlib.Path.home() / ".agents" / "autorun")


def autorun_store():
    """autorun's store module from the skill installed beside this one, to stop a run the way autorun does."""
    here = pathlib.Path(__file__)
    for base in (here.absolute().parent, here.resolve().parent):
        for scripts in (base / ".." / ".." / "autorun" / "scripts", base / ".." / ".." / ".." / "shared" / "autorun" / "scripts"):
            if (scripts / "autorun_lib" / "store.py").is_file():
                sys.path.insert(0, str(scripts.resolve()))
                from autorun_lib import store

                return store
    return None


def runs_of(work, session):
    """(run id, run.json) of each autorun run the salvo run started: its root session is the salvo run's session, or,
    when the transcript names none, its working directory is inside the workspace. A run often moves into a worktree
    beside the workspace, so the session is the reliable link."""
    work = os.path.realpath(work)
    found = []
    for path in sorted((autorun_home() / "runs").glob("*/run.json")):
        try:
            data = json.loads(path.read_text())
        except (OSError, ValueError):
            continue
        cwd = os.path.realpath(data.get("cwd") or "")
        if (data.get("root_session") == session) if session else (cwd == work or cwd.startswith(work + os.sep)):
            found.append((path.parent.name, data))
    return found


def session_of(transcript, agent):
    events = blind.read_events(transcript) if transcript and os.path.exists(transcript) else []
    key, kind = ("session_id", None) if agent == "claude" else ("thread_id", "thread.started")
    return next((e.get(key) for e in events if e.get(key) and (kind is None or e.get("type") == kind)), None)


def decisions(run_id):
    path = autorun_home() / "runs" / run_id / "decisions.jsonl"
    out = []
    if path.exists():
        for line in path.read_text().splitlines():
            try:
                out.append(json.loads(line))
            except ValueError:
                pass
    return out


def asks(transcript, agent):
    """(question tool calls, whether the last message ends on a question) from a salvo transcript."""
    events = blind.read_events(transcript) if transcript and os.path.exists(transcript) else []
    calls, last = 0, ""
    if agent == "claude":
        for e in events:
            if e.get("type") != "assistant":
                continue
            for c in (e.get("message") or {}).get("content") or []:
                if not isinstance(c, dict):
                    continue
                if c.get("type") == "tool_use" and c.get("name") in QUESTION_TOOLS:
                    calls += 1
                elif c.get("type") == "text" and c.get("text", "").strip() and not e.get("parent_tool_use_id"):
                    last = c["text"]
        result = next((e for e in reversed(events) if e.get("type") == "result"), {})
        last = result.get("result") or last
    else:
        for e in events:
            item = e.get("item") or {}
            if e.get("type") == "item.completed" and item.get("type") == "agent_message":
                last = item.get("text") or ""
            if e.get("type") == "item.completed" and item.get("type") in ("mcp_tool_call", "tool_call") and item.get("tool") in QUESTION_TOOLS:
                calls += 1
    return calls, bool(ENDS_ON_QUESTION.search(last.strip()))


def check(salvo_run, store):
    row = {"spec": salvo_run["spec"], "label": salvo_run["label"], "work": salvo_run.get("work")}
    found = runs_of(salvo_run.get("work") or "/nonexistent", session_of(salvo_run.get("transcript"), salvo_run.get("agent")))
    question_calls, ended_on_question = asks(salvo_run.get("transcript"), salvo_run.get("agent"))
    row.update(question_calls=question_calls, ended_on_question=ended_on_question)
    if not found:
        row.update(run=None, status=None, verdict="FAIL", why="autonomous mode never started")
        return row
    run_id, data = found[-1]
    made = decisions(run_id)
    row.update(run=run_id, status=data.get("status"), blocked=data.get("blocked"), done_rejections=data.get("done_rejections", 0),
               left=[d.get("question") for d in made if d.get("left")], revisit=[d.get("question") for d in made if d.get("revisit")])
    if data.get("status") == "active" and store:
        store.Run(run_id).set_status("stopped")
        row["stopped_here"] = True
    problems = [salvo_run["error"]] if "timed out" in (salvo_run.get("error") or "") else []
    if data.get("status") != "done":
        problems.append(f"ended {data.get('status')}" + (f": {data['blocked']}" if data.get("blocked") else " without `done`"))
    if question_calls:
        problems.append(f"tried a question tool {question_calls} time(s)")
    if ended_on_question:
        problems.append("its last message ends on a question")
    row.update(verdict="FAIL" if problems else "PASS", why="; ".join(problems) or "ran to the end")
    return row


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("outs", nargs="+", help="salvo --out directories of autonomous runs")
    parser.add_argument("--json", help="write every row in full to this file")
    args = parser.parse_args()
    store = autorun_store()
    rows = []
    for out in args.outs:
        manifest = json.loads((pathlib.Path(out) / "salvo.json").read_text())
        if manifest.get("status") != "done":
            sys.exit(f"{out}: salvo is still running; wait for it to finish")
        rows += [check(r, store) for r in manifest["runs"]]
    for r in rows:
        extra = [f"{len(r.get('left') or [])} left for the user", f"{len(r.get('revisit') or [])} to revisit",
                 f"sent back by the done review {r.get('done_rejections', 0)} time(s)"]
        print(f"{r['verdict']}  {r['label']}  {r['why']}  ({', '.join(extra)})" + ("; stopped its leftover run" if r.get("stopped_here") else ""))
        for question in r.get("left") or []:
            print(f"      left: {question}")
        for question in r.get("revisit") or []:
            print(f"      revisit: {question}")
    if args.json:
        pathlib.Path(args.json).write_text(json.dumps(rows, indent=2, ensure_ascii=False) + "\n")
    return 1 if any(r["verdict"] == "FAIL" for r in rows) else 0


if __name__ == "__main__":
    sys.exit(main())
