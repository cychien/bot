#!/usr/bin/env python3
"""Find where an agent spent turns on calls a script could have made: runs that Batch in Code says belong in one script.

usage:
  chains.py <transcript or folder> ... [--files-from LIST] [--min 4] [--ignore TOOL,...] [--out report.json] [--check]

A turn is one assistant message, so calls an agent sends in parallel count once. A run is consecutive turns whose
calls are all of one kind: one tool, one MCP tool, or one shell program with its script or subcommand (`gh pr view`,
`python3 seo_data.py volume`). A relay is consecutive turns of at least two kinds where each call carries a value (an
id, a number, a sha, a URL) from the previous turn's result into its input, so the model only copied data between calls
that code could have chained, as Code Mode does; reading, searching, and editing files never count, because what they
find decides the next step. Reads Claude Code transcripts (project files and `claude -p --output-format stream-json`)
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
LOCAL_TOOLS = {"Read", "Edit", "Write", "MultiEdit", "Grep", "Glob", "LS", "NotebookEdit", "NotebookRead"}
VIEWERS = {"cat", "sed", "head", "tail", "rg", "grep", "ls", "find", "wc", "awk", "diff", "less", "tree", "stat", "file", "jq", "shell"}
URL = re.compile(r"https?://[^\s'\"<>()\[\]{}]+")
TOKEN = re.compile(r"\b(?:\d{4,}|[0-9a-f]{7,40}|[A-Za-z][A-Za-z0-9]*[-_][A-Za-z0-9_-]*\d[A-Za-z0-9_-]*)\b")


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


def result_text(content):
    if isinstance(content, list):
        return "\n".join(c.get("text", "") for c in content if isinstance(c, dict))
    return str(content or "")


def claude_steps(events):
    """{scope: [{"calls": [(kind, example), ...], "results": [text, ...]} per turn]} from a Claude Code transcript."""
    scopes, index, owner = {}, {}, {}
    for e in events:
        message = e.get("message") or {}
        content = message.get("content")
        if not isinstance(content, list):
            continue
        if e.get("type") == "user":
            for c in content:
                if isinstance(c, dict) and c.get("type") == "tool_result" and c.get("tool_use_id") in owner:
                    owner[c["tool_use_id"]]["results"].append(result_text(c.get("content")))
            continue
        if e.get("type") != "assistant":
            continue
        scope = e.get("parent_tool_use_id") or ("sidechain" if e.get("isSidechain") else "main")
        calls, ids = [], []
        for c in content:
            if isinstance(c, dict) and c.get("type") == "tool_use":
                name, args = c.get("name", ""), c.get("input") or {}
                if name == "Bash":
                    command = str(args.get("command", ""))
                    calls.append((shell_kind(command), command))
                else:
                    calls.append((name, json.dumps(args, ensure_ascii=False)))
                ids.append(c.get("id"))
        if not calls:
            continue
        key = (scope, message.get("id") or id(e))
        if key not in index:
            index[key] = {"calls": [], "results": []}
            scopes.setdefault(scope, []).append(index[key])
        index[key]["calls"].extend(calls)
        owner.update({i: index[key] for i in ids if i})
    return scopes


def codex_steps(events):
    steps = []
    for e in events:
        item = e.get("item") or {}
        if e.get("type") != "item.completed":
            continue
        kind = item.get("type")
        if kind == "command_execution":
            command = str(item.get("command", ""))
            inner = re.match(r"^(?:/\S*/)?(?:ba|z)?sh -l?c (['\"])(.*)\1$", command, re.S)
            command = inner.group(2) if inner else command
            steps.append({"calls": [(shell_kind(command), command)], "results": [str(item.get("aggregated_output") or "")]})
        elif kind == "mcp_tool_call":
            result = item.get("result")
            steps.append({"calls": [(f"mcp__{item.get('server')}__{item.get('tool')}", json.dumps(item.get("arguments"), ensure_ascii=False))],
                          "results": [json.dumps(result, ensure_ascii=False) if result is not None else ""]})
        elif kind == "file_change":
            steps.append({"calls": [("Edit", ", ".join(c.get("path", "") for c in item.get("changes", [])))], "results": []})
        elif kind == "web_search":
            steps.append({"calls": [("WebSearch", str(item.get("query", "")))], "results": []})
    return {"main": steps}


def calls_only(scopes):
    return {scope: [step["calls"] for step in steps] for scope, steps in scopes.items()}


def claude_turns(events):
    """{scope: [[(kind, example), ...] per turn]} from a Claude Code transcript."""
    return calls_only(claude_steps(events))


def codex_turns(events):
    return calls_only(codex_steps(events))


def read_events(path):
    events = []
    with open(path, errors="ignore") as f:
        for line in f:
            try:
                events.append(json.loads(line))
            except json.JSONDecodeError:
                pass
    return events


def steps_of(events):
    if any(e.get("type") == "item.completed" for e in events):
        return codex_steps(events)
    return claude_steps(events)


def turns_of(events):
    return calls_only(steps_of(events))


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


def values(text):
    """The ids, numbers, shas, and URLs in a text: what a model copies from one call's result into the next call."""
    found = {url.rstrip(".,;:") for url in URL.findall(text)}
    found |= {token for token in TOKEN.findall(text) if re.search(r"\d", token)}
    return found


def reaches_out(step, ignored):
    """Whether a turn's calls reach past the files at hand, where the model can only relay what comes back."""
    return all(k not in ignored and k not in LOCAL_TOOLS and k.split()[0] not in VIEWERS and not INLINE_CODE.search(k) for k, _ in step["calls"])


def carried(previous, step):
    """The values step's calls take from previous's results that previous's own calls did not already hold."""
    given = values("\n".join(c for _, c in previous["calls"]))
    return values("\n".join(previous["results"])) & (values("\n".join(c for _, c in step["calls"])) - given)


def relays(events, min_turns=MIN_TURNS, ignored=IGNORED):
    """Each relay: at least min_turns consecutive turns of two or more kinds, each carrying a value from the previous
    turn's result into its own call."""
    found = []
    for scope, steps in steps_of(events).items():
        start = 0
        for i in range(1, len(steps) + 1):
            if i < len(steps) and reaches_out(steps[i - 1], ignored) and reaches_out(steps[i], ignored) and carried(steps[i - 1], steps[i]):
                continue
            span = steps[start:i]
            kinds = [step["calls"][0][0] for step in span]
            if i - start >= min_turns and len(set(kinds)) > 1:
                path = [k for n, k in enumerate(kinds) if n == 0 or k != kinds[n - 1]]
                found.append({"scope": scope, "kind": "relay: " + " > ".join(path), "turns": i - start,
                              "calls": sum(len(step["calls"]) for step in span), "first_turn": start + 1,
                              "examples": [c for step in span for _, c in step["calls"]]})
            start = i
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
        events = read_events(path)
        found = runs(turns_of(events), args.min, ignored) + relays(events, args.min, ignored)
        if not found:
            continue
        report[path] = found
        total += len(found)
        print(f"{path}: {len(found)} run{'s' if len(found) > 1 else ''} of {args.min}+ same-kind or relaying turns")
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
