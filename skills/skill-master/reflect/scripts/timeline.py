#!/usr/bin/env python3
"""Where a Claude Code session's time and tokens went, stretch by stretch, without reading the whole transcript.

usage:
  timeline.py <session.jsonl | current> [--first TEXT] [--since TEXT] [--until TEXT] [--slow SECONDS] [--json FILE]
  timeline.py <session.jsonl | current> --excerpt N [--chars N]

A stretch starts at each user prompt, each skill the session loads (a /command or a read of a SKILL.md), and each todo
step guard shows. Per stretch: wall time, lead turns, tool calls and their wait, tool errors, output tokens, how much the
lead's context grew, and the subagents it started, with flags for what usually wastes a session: a slow call, one kind
of call four or more turns in a row, four or more turns that only carried a result into the next call (a relay
code could chain), repeated tool errors, turns spent on background notifications, a tool result too
big to keep re-reading, and idle gaps. --excerpt prints one stretch as a compact transcript, so only flagged stretches
are ever read in full. current finds this session's transcript the way profile.py does.
"""
import argparse
import importlib.util
import json
import os
import pathlib
import re
import sys


def sibling(path, name):
    """A module from this skill or one installed beside it, loaded by path: profile.py would shadow the standard library's."""
    for base in (pathlib.Path(__file__).absolute().parent, pathlib.Path(__file__).resolve().parent):
        found = pathlib.Path(os.path.normpath(base / path))
        if found.is_file():
            spec = importlib.util.spec_from_file_location(name, found)
            module = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(module)
            return module
    return None


session_files = sibling("../../telemetry/scripts/profile.py", "session_profile") or sibling(
    "../../../shared/telemetry/scripts/profile.py", "session_profile"
)
chains = sibling("chains.py", "reflect_chains")
REPEAT_TURNS = 4
ERRORS = 2
NOTIFY_SHARE = 0.25
BIG_RESULT_CHARS = 20000
IDLE_S = 300
COMMAND = re.compile(r"<command-name>/?([\w:-]+)</command-name>")
SKILL_READ = re.compile(r"([\w-]+)/SKILL\.md$")
TODO_SHOW = re.compile(r"todo show (\d+)")
STEP_TITLE = re.compile(r"^Item \d+ \(from [\w-]+\):\n(.+)$", re.M)
NOTIFICATION = ("<task-notification>", "Stop hook feedback", "[SYSTEM NOTIFICATION")


def parts(row):
    content = (row.get("message") or {}).get("content")
    return [content] if isinstance(content, str) else [p for p in content or [] if isinstance(p, dict)]


def result_text(part):
    content = part.get("content")
    return content if isinstance(content, str) else " ".join(c.get("text", "") for c in content or [] if isinstance(c, dict))


def boundary(row, step_titles):
    """The label of the stretch this row starts, or None."""
    if row.get("type") != "user" or row.get("isMeta"):
        return None
    for part in parts(row):
        text = part if isinstance(part, str) else part.get("text", "") if part.get("type") == "text" else ""
        if text.startswith(NOTIFICATION) or not text.strip():
            continue
        if found := COMMAND.search(text):
            return f"/{found.group(1)}"
        if not text.startswith("<"):
            return "prompt: " + " ".join(text.split())[:70]
    for part in parts(row):
        if isinstance(part, dict) and part.get("tool_use_id") in step_titles:
            return "step: " + step_titles[part["tool_use_id"]]
    return None


def skill_loads(row):
    for part in parts(row):
        if isinstance(part, dict) and part.get("type") == "tool_use":
            given = part.get("input") or {}
            if part.get("name") == "Skill" and given.get("skill"):
                yield given["skill"]
            if part.get("name") == "Read" and (found := SKILL_READ.search(given.get("file_path", ""))):
                yield found.group(1)


class Stretch:
    def __init__(self, label, start):
        self.label, self.start, self.end = label, start, start
        self.turns = self.calls = self.errors = self.notifications = self.output = 0
        self.wait, self.context, self.agents, self.flags, self.rows = 0.0, [], [], [], []
        self.skills, self.big, self.slow = set(), [], []

    def as_dict(self, first):
        return {"label": self.label, "at_min": round((self.start - first).total_seconds() / 60, 1),
                "wall_min": round((self.end - self.start).total_seconds() / 60, 1), "turns": self.turns, "tool_calls": self.calls,
                "tool_wait_min": round(self.wait / 60, 1), "errors": self.errors, "notification_turns": self.notifications,
                "output_k": round(self.output / 1000, 1), "context_growth_k": round((max(self.context, default=0) - min(self.context, default=0)) / 1000),
                "skills": sorted(self.skills), "subagents": self.agents, "flags": self.flags}


def subagents(session):
    """(start, end, description, output tokens) of each subagent transcript beside the session."""
    found = []
    for path in sorted((session.parent / session.stem / "subagents").glob("*.jsonl")):
        rows = session_files.load(path)
        if not rows:
            continue
        meta = path.with_suffix(".meta.json")
        description = json.loads(meta.read_text()).get("description", "") if meta.exists() else ""
        output = sum(((r.get("message") or {}).get("usage") or {}).get("output_tokens") or 0 for r in rows if r.get("type") == "assistant")
        found.append((session_files.ts(rows[0]["timestamp"]), session_files.ts(rows[-1]["timestamp"]), description, output))
    return found


def repeats(rows):
    """Runs of one kind of call, and relays that only carried a result into the next call, four or more lead turns long,
    found the way eval-skill's audit finds them."""
    return chains.runs(chains.claude_turns(rows), REPEAT_TURNS) + chains.relays(rows, REPEAT_TURNS)


def build(rows, session, slow_s):
    step_titles, pending, stretches = {}, {}, []
    for row in rows:
        for part in parts(row):
            if isinstance(part, dict) and part.get("type") == "tool_use" and (m := TODO_SHOW.search(json.dumps(part.get("input")))):
                step_titles[part["id"]] = f"todo {m.group(1)}"
            if isinstance(part, dict) and part.get("type") == "tool_result" and part.get("tool_use_id") in step_titles:
                if title := STEP_TITLE.search(result_text(part)):
                    step_titles[part["tool_use_id"]] = title.group(1)[:70]
    seen = set()
    for row in rows:
        moment = session_files.ts(row["timestamp"])
        label = boundary(row, step_titles)
        if label or not stretches:
            stretches.append(Stretch(label or "start", moment))
        current = stretches[-1]
        if current.rows and not pending and (moment - current.end).total_seconds() >= IDLE_S:
            current.flags.append(f"idle {(moment - current.end).total_seconds() / 60:.0f}m before {moment:%H:%M}")
        current.end, current.rows = moment, [*current.rows, row]
        current.skills.update(skill_loads(row))
        message = row.get("message") or {}
        if row.get("type") == "assistant" and message.get("id") not in seen:
            seen.add(message.get("id"))
            current.turns += 1
            usage = message.get("usage") or {}
            current.output += usage.get("output_tokens") or 0
            current.context.append(session_files.context_tokens(usage))
        if row.get("type") == "user" and any(isinstance(p, str) and p.startswith(NOTIFICATION) for p in parts(row)):
            current.notifications += 1
        for part in parts(row):
            if not isinstance(part, dict):
                continue
            if part.get("type") == "tool_use":
                pending[part["id"]] = (moment, part.get("name"), json.dumps(part.get("input"), ensure_ascii=False))
            elif part.get("type") == "tool_result" and part.get("tool_use_id") in pending:
                began, name, given = pending.pop(part["tool_use_id"])
                seconds = (moment - began).total_seconds()
                current.calls += 1
                current.errors += bool(part.get("is_error"))
                if name not in ("Agent", "AskUserQuestion"):
                    current.wait += seconds
                    if seconds >= slow_s:
                        current.slow.append(f"slow {name} {seconds / 60:.1f}m: {given[:90]}")
                if len(text := result_text(part)) >= BIG_RESULT_CHARS:
                    current.big.append(f"big result {len(text) // 1000}k chars from {name}: {given[:70]}")
    for began, ended, description, output in subagents(session):
        owner = next((s for s in reversed(stretches) if s.start <= began), stretches[0])
        owner.agents.append({"description": description[:60], "wall_min": round((ended - began).total_seconds() / 60, 1),
                             "output_k": round(output / 1000, 1)})
    for stretch in stretches:
        stretch.flags = stretch.slow[:3] + stretch.big[:3] + stretch.flags
        if stretch.errors >= ERRORS:
            stretch.flags.append(f"{stretch.errors} tool errors")
        if stretch.turns and stretch.notifications / stretch.turns >= NOTIFY_SHARE:
            stretch.flags.append(f"{stretch.notifications} of {stretch.turns} turns answered background notifications")
        for run in repeats(stretch.rows):
            relay = run["kind"].removeprefix("relay: ")
            stretch.flags.append(f"{run['turns']} turns relaying results between calls: {relay}" if relay != run["kind"]
                                 else f"{run['turns']} turns in a row of {run['kind']}")
    return stretches


def excerpt(stretch, chars):
    """The stretch as a compact transcript: what the lead said and called, and what came back, each clipped."""
    lines = []
    for row in stretch.rows:
        at = f"{session_files.ts(row['timestamp']):%H:%M:%S}"
        for part in parts(row):
            if isinstance(part, str):
                lines.append(f"[{at}] user: {part[:300]}")
            elif part.get("type") == "text" and part.get("text", "").strip():
                lines.append(f"[{at}] {row.get('type')}: {part['text'].strip()[:400]}")
            elif part.get("type") == "tool_use":
                lines.append(f"[{at}] call {part.get('name')}: {json.dumps(part.get('input'), ensure_ascii=False)[:300]}")
            elif part.get("type") == "tool_result":
                mark = "error" if part.get("is_error") else "result"
                lines.append(f"[{at}] {mark}: {' '.join(result_text(part).split())[:300]}")
    text = "\n".join(lines)
    return text if len(text) <= chars else text[:chars] + f"\n... clipped at {chars} chars; narrow it with --since/--until"


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("session", help="a transcript, or current for this session's")
    parser.add_argument("--first")
    parser.add_argument("--since")
    parser.add_argument("--until")
    parser.add_argument("--slow", type=float, default=120)
    parser.add_argument("--json", metavar="FILE", help="write every stretch in full to this file")
    parser.add_argument("--excerpt", type=int, metavar="N")
    parser.add_argument("--chars", type=int, default=20000)
    args = parser.parse_args()
    session = session_files.current_session(args.first) if args.session == "current" else pathlib.Path(args.session)
    rows = session_files.load(session)
    window = session_files.Window()
    if args.since:
        window.start = session_files.first_prompt(rows, args.since, None)
    if args.until:
        window.end = session_files.first_prompt(rows, args.until, window.start)
    rows = [r for r in rows if window.holds(r) and r.get("type") in ("user", "assistant")]
    if not rows:
        sys.exit("timeline: no user or assistant turns in that window")
    stretches = build(rows, session, args.slow)
    if args.excerpt is not None:
        if not 1 <= args.excerpt <= len(stretches):
            sys.exit(f"timeline: --excerpt takes 1 to {len(stretches)}")
        print(excerpt(stretches[args.excerpt - 1], args.chars))
        return
    first = stretches[0].start
    found = [s.as_dict(first) for s in stretches]
    if args.json:
        pathlib.Path(args.json).write_text(json.dumps(found, indent=2, ensure_ascii=False) + "\n")
    wall = (stretches[-1].end - first).total_seconds() / 60
    print(f"{session}\n{len(found)} stretches over {wall:.0f} minutes; flagged ones first by time, then the rest\n")
    print(f"{'#':>3} {'at':>6} {'wall':>6} {'turns':>5} {'calls':>5} {'wait':>6} {'err':>3} {'out_k':>6} {'ctx+k':>6}  stretch")
    order = sorted(range(len(found)), key=lambda i: (not found[i]["flags"], -found[i]["wall_min"]))
    for i in order:
        s = found[i]
        print(f"{i + 1:>3} {s['at_min']:>5}m {s['wall_min']:>5}m {s['turns']:>5} {s['tool_calls']:>5} {s['tool_wait_min']:>5}m "
              f"{s['errors']:>3} {s['output_k']:>6} {s['context_growth_k']:>6}  {s['label']}"
              + (f"  [{', '.join(s['skills'])}]" if s["skills"] else ""))
        for agent in s["subagents"]:
            print(f"{'':>45}  subagent {agent['wall_min']}m, {agent['output_k']}k out: {agent['description']}")
        for flag in s["flags"]:
            print(f"{'':>45}  ! {flag}")


if __name__ == "__main__":
    main()
