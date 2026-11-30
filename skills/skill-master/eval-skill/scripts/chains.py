#!/usr/bin/env python3
"""Find where an agent made the same kind of call turn after turn: runs that Batch in Code says belong in one script.

usage:
  chains.py <transcript or folder> ... [--files-from LIST] [--min 4] [--ignore TOOL,...] [--out report.json] [--check]

A turn is one assistant message, so calls an agent sends in parallel count once. A run is consecutive turns whose
calls are all of one kind: one tool, one MCP tool, or one shell program with its script or subcommand (`gh pr view`,
`python3 seo_data.py volume`). Reads Claude Code transcripts (project files and `claude -p --output-format stream-json`)
and `codex exec --json` transcripts. Prints each run with two example calls; --out writes every run in full; --check
exits 1 when any run is found.
"""
import argparse
import json
import os
import re
import shlex
import sys

MIN_TURNS = 4
IGNORED = {"TodoWrite", "Agent", "Task", "SendMessage", "AskUserQuestion", "ToolSearch", "Skill"}
INLINE_CODE = re.compile(r" -[ce]?$")
INTERPRETERS = {"python", "python3", "node", "deno", "bun", "ruby", "perl", "bash", "sh", "zsh", "uv", "npx", "pnpm", "yarn"}
SUBCOMMANDS = {"git": 1, "gh": 2, "npm": 1, "docker": 1, "kubectl": 1, "wrangler": 1, "cargo": 1, "go": 1, "brew": 1, "aws": 2, "gcloud": 2}
LEADING = re.compile(r"^(?:(?:cd|pushd|export|source|set|ulimit)\s[^;&|]*(?:&&|;)\s*)+")
SETUP_LINE = re.compile(r"^\s*(?:#.*|(?:cd|pushd|export|source|set|ulimit)(?:\s[^;&|]*)?|[A-Za-z_][A-Za-z0-9_]*=\S*)?\s*$")
FUNCTION = re.compile(r"(?:function\s+)?([A-Za-z_]\w*)\s*\(\)\s*\{(.*?)\}")
SEGMENTS = re.compile(r"&&|\|\||;")
PRODUCERS = {"echo", "printf", "cat"}
PREAMBLE = {"echo", "printf", "[", "[[", "test", "true", ":", "trap", "sleep"}
ASSIGNMENTS = re.compile(r"^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+")
EXAMPLE_CHARS = 100


def words(command):
    try:
        return shlex.split(command, comments=True)
    except ValueError:
        return command.split()


def positional(tokens):
    return [t for t in tokens if not t.startswith("-")]


def main_command(command):
    """The command that does the work: continuations joined, comments, cd/export/assignment setup, and shell function
    definitions skipped, and a call to a function defined in the same command resolved to the function's body."""
    command = command.replace("\\\n", " ")
    functions = {}

    def define(match):
        functions[match.group(1)] = match.group(2)
        return ";"

    candidates = []
    for line in command.splitlines():
        for segment in SEGMENTS.split(FUNCTION.sub(define, line)):
            segment = ASSIGNMENTS.sub("", segment.strip().lstrip("({ ").strip())
            if segment and not SETUP_LINE.match(segment):
                candidates.append(segment)
    for segment in candidates:
        name, _, given = segment.partition(" ")
        if name in functions:
            return main_command(functions[name].replace('"$@"', given).replace("$@", given)) or segment
        if name not in PREAMBLE or "|" in segment:
            return segment
    return candidates[0] if candidates else ""


def shell_kind(command):
    """The kind of a shell command: its program, plus the script or subcommand that says what it does."""
    line = main_command(command)
    program = os.path.basename(words(line)[0]) if words(line) else ""
    if program in PRODUCERS and "|" in line:
        line = ASSIGNMENTS.sub("", line.split("|", 1)[1].strip())
    tokens = words(line)
    while tokens and tokens[0] in ("env", "time", "nohup", "sudo", "exec"):
        tokens = tokens[1:]
    while tokens and tokens[0] == "timeout":
        tokens = tokens[2:]
    if not tokens:
        return "shell"
    program = os.path.basename(tokens[0])
    rest = tokens[1:]
    if program in INTERPRETERS or re.fullmatch(r"python[\d.]*", program):
        if program == "uv" and rest[:1] == ["run"]:
            rest = rest[1:]
        if rest[:1] in (["-"], ["-c"], ["-e"]) or (rest and rest[0].startswith("<")):
            return f"{program} -"
        args = positional(rest)
        if not args:
            return program
        script = os.path.basename(args[0])
        sub = args[1] if len(args) > 1 and re.fullmatch(r"[a-z][a-z0-9-]*", args[1]) else ""
        return " ".join(filter(None, [program, script, sub]))
    depth = SUBCOMMANDS.get(program, 0)
    return " ".join([program, *positional(rest)[:depth]])


def claude_turns(events):
    """{scope: [[(kind, example), ...] per turn]} from a Claude Code transcript."""
    scopes, index = {}, {}
    for e in events:
        if e.get("type") != "assistant":
            continue
        message = e.get("message") or {}
        content = message.get("content")
        if not isinstance(content, list):
            continue
        scope = e.get("parent_tool_use_id") or ("sidechain" if e.get("isSidechain") else "main")
        calls = []
        for c in content:
            if isinstance(c, dict) and c.get("type") == "tool_use":
                name, args = c.get("name", ""), c.get("input") or {}
                if name == "Bash":
                    command = str(args.get("command", ""))
                    calls.append((shell_kind(command), command))
                else:
                    calls.append((name, json.dumps(args, ensure_ascii=False)))
        if not calls:
            continue
        key = (scope, message.get("id") or id(e))
        if key in index:
            index[key].extend(calls)
        else:
            index[key] = calls
            scopes.setdefault(scope, []).append(calls)
    return scopes


def codex_turns(events):
    turns = []
    for e in events:
        item = e.get("item") or {}
        if e.get("type") != "item.completed":
            continue
        kind = item.get("type")
        if kind == "command_execution":
            command = str(item.get("command", ""))
            inner = re.match(r"^(?:/\S*/)?(?:ba|z)?sh -l?c (['\"])(.*)\1$", command, re.S)
            command = inner.group(2) if inner else command
            turns.append([(shell_kind(command), command)])
        elif kind == "mcp_tool_call":
            turns.append([(f"mcp__{item.get('server')}__{item.get('tool')}", json.dumps(item.get("arguments"), ensure_ascii=False))])
        elif kind == "file_change":
            turns.append([("Edit", ", ".join(c.get("path", "") for c in item.get("changes", [])))])
        elif kind == "web_search":
            turns.append([("WebSearch", str(item.get("query", "")))])
    return {"main": turns}


def read_events(path):
    events = []
    with open(path, errors="ignore") as f:
        for line in f:
            try:
                events.append(json.loads(line))
            except json.JSONDecodeError:
                pass
    return events


def turns_of(events):
    if any(e.get("type") == "item.completed" for e in events):
        return codex_turns(events)
    return claude_turns(events)


def runs(scopes, min_turns=MIN_TURNS, ignored=IGNORED):
    """Each run of at least min_turns consecutive turns whose calls are all one kind."""
    found = []
    for scope, turns in scopes.items():
        current, start = None, 0
        for i, calls in enumerate([*turns, None]):
            kinds = {k for k, _ in calls} if calls else set()
            kind = next(iter(kinds)) if len(kinds) == 1 else None
            if kind is not None and kind == current:
                continue
            if current is not None and current not in ignored and not INLINE_CODE.search(current) and i - start >= min_turns:
                span = turns[start:i]
                found.append({"scope": scope, "kind": current, "turns": i - start, "calls": sum(len(t) for t in span), "first_turn": start + 1,
                              "examples": [c for t in span for _, c in t]})
            current, start = kind, i
    return sorted(found, key=lambda r: -r["turns"])


def transcripts(paths):
    for path in paths:
        if os.path.isdir(path):
            for root, _, files in os.walk(path):
                yield from (os.path.join(root, f) for f in sorted(files) if f.endswith((".jsonl", ".json")))
        else:
            yield path


def clip(text):
    text = " ".join(str(text).split())
    return text if len(text) <= EXAMPLE_CHARS else text[:EXAMPLE_CHARS - 3] + "..."


def main():
    p = argparse.ArgumentParser(description="Find runs of same-kind calls across consecutive turns in agent transcripts.")
    p.add_argument("paths", nargs="*", metavar="TRANSCRIPT", help="transcript files, or folders searched for .jsonl and .json files")
    p.add_argument("--files-from", metavar="LIST", help="also read transcript paths from this file, one per line; - reads stdin")
    p.add_argument("--min", type=int, default=MIN_TURNS, help="the fewest consecutive turns that count as a run (default %(default)d)")
    p.add_argument("--ignore", default="", help="more tools to ignore, comma-separated (always ignored: %s)" % ", ".join(sorted(IGNORED)))
    p.add_argument("--out", help="write every run with all its calls to this JSON file")
    p.add_argument("--check", action="store_true", help="exit 1 when any run is found")
    args = p.parse_args()
    ignored = IGNORED | {t.strip() for t in args.ignore.split(",") if t.strip()}
    if args.files_from:
        listed = sys.stdin if args.files_from == "-" else open(args.files_from)
        args.paths += [line.strip() for line in listed if line.strip()]
    if not args.paths:
        p.error("name at least one transcript, folder, or --files-from list")
    report, total = {}, 0
    for path in transcripts(args.paths):
        found = runs(turns_of(read_events(path)), args.min, ignored)
        if not found:
            continue
        report[path] = found
        total += len(found)
        print(f"{path}: {len(found)} run{'s' if len(found) > 1 else ''} of {args.min}+ same-kind turns")
        for r in found:
            where = "" if r["scope"] == "main" else f" in {r['scope']}"
            print(f"  turns {r['first_turn']}-{r['first_turn'] + r['turns'] - 1}{where}: {r['turns']} turns, {r['calls']} calls of {r['kind']}")
            for example in r["examples"][:2]:
                print(f"    {clip(example)}")
    if args.out:
        with open(args.out, "w") as f:
            json.dump(report, f, indent=2, ensure_ascii=False)
    print(f"{total} run{'s' if total != 1 else ''} found" + (f"; every call in {args.out}" if args.out else ""))
    if args.check and total:
        sys.exit(1)


if __name__ == "__main__":
    main()
