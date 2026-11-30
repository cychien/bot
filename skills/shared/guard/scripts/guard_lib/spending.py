"""Guard's spend gate: price a call to a script that spends money before it runs. The user approves it, or, in an
autonomous run, the gate approves it itself while today's spend stays within the daily budget the user set."""
import json
import os
import re
import subprocess

from . import autonomy, shell, spend

ESTIMATE_TIMEOUT_SECONDS = 30
MARKER_BYTES = 4096
PYTHON = re.compile(r"python[\d.]*$")
UNRESOLVED = re.compile(r"[$`]")
APPROVAL = re.compile(r"\A(?:spend )?ok((?:\s+[0-9a-f]{16})+)\s*(?:\n|\Z)", re.I)
TICKET_WRITERS = {"write", "edit", "multiedit", "notebookedit"}
TICKETS_DIR = "guard/spend"
FILE_WRITERS = {"rm", "mv", "cp", "tee", "touch", "ln", "install", "truncate", "dd", "chmod", "rsync"}
IN_PLACE_EDITORS = {"sed", "perl"}
HEREDOC = re.compile(r"<<-?\s*(['\"]?)(\w+)\1[^\n]*\n.*?\n\s*\2\b", re.S)
QUOTED = re.compile(r"'[^']*'|\"(?:[^\"\\]|\\.)*\"")
REDIRECT_INTO_TICKETS = re.compile(r">>?\s*\S*guard/spend")
SPELL_OUT = ("Spend gate: this command runs a script that spends money with an argument the shell fills in ($ or a backtick), "
             "so guard cannot price it. Run the script with every argument written out, not through a variable or a function.")
UNKNOWN_DIR = ("Spend gate: this command runs a script that spends money after a `cd` guard cannot follow, so it cannot price the "
               "call. Run it from its directory without the leading cd.")
BUDGET_LOCKED = ("Spend gate: only the user changes the daily budget, and never during an autonomous run. Keep working within "
                 "today's budget, or without paid calls.")
TAMPERING = ("Spend tickets record the user's approvals, and only guard and the paying script write them. Price a call by "
             "running the script itself; to see pending approvals, run `guard.py spend list`.")


def _gated_script(tokens, workdir):
    """(prefix that runs the script, its absolute path, its arguments) when tokens run a spend-gated script, else None."""
    if not tokens:
        return None
    if PYTHON.match(os.path.basename(tokens[0])):
        i = 1
        while i < len(tokens) and tokens[i].startswith("-") and tokens[i] not in ("-c", "-m"):
            i += 1
        if i >= len(tokens) or tokens[i] in ("-c", "-m"):
            return None
        prefix, path, args = tokens[:i], tokens[i], tokens[i + 1:]
    elif "/" in tokens[0]:
        prefix, path, args = [], tokens[0], tokens[1:]
    else:
        return None
    full = os.path.normpath(os.path.join(workdir, os.path.expanduser(path)))
    try:
        with open(full, "rb") as f:
            if spend.MARKER.encode() not in f.read(MARKER_BYTES):
                return None
    except OSError:
        return None
    return prefix, full, args


def _price(prefix, path, args, workdir, autonomous):
    """The script's own price for this call, or a message saying why it could not be priced."""
    shown = " ".join([os.path.basename(path), *args])
    env = {**os.environ, spend.ESTIMATE_ENV: "1", spend.AUTONOMOUS_ENV: "1" if autonomous else "0"}
    try:
        r = subprocess.run([*prefix, path, *args], cwd=workdir, env=env, stdin=subprocess.DEVNULL,
                           capture_output=True, text=True, timeout=ESTIMATE_TIMEOUT_SECONDS)
    except (OSError, subprocess.TimeoutExpired) as e:
        return f"Spend gate could not price `{shown}`: {e}"
    priced = [line for line in r.stdout.splitlines() if line.lstrip().startswith("{")]
    if r.returncode != 0:
        tail = (r.stderr or r.stdout).strip()[-800:]
        return f"Spend gate could not price `{shown}` (exit {r.returncode}):\n{tail}\nFix the command so it runs, then run it again."
    if not priced:
        return None
    try:
        found = json.loads(priced[-1])
        found["usd"] = float(found["usd"])
        found.setdefault("service", "a paid service")
        found.setdefault("detail", shown)
    except (ValueError, KeyError, TypeError):
        return f"Spend gate could not read the price `{shown}` printed: {priced[-1][:300]}"
    return found


def _touches_tickets(event, command):
    tool = (event.tool or "").lower()
    target = str((event.tool_input or {}).get("file_path") or "") if isinstance(event.tool_input, dict) else ""
    if tool in TICKET_WRITERS and TICKETS_DIR in target.replace(os.sep, "/"):
        return TAMPERING
    return TAMPERING if command and TICKETS_DIR in command and _writes_tickets(command) else None


def _writes_tickets(line, depth=0):
    line = HEREDOC.sub("", line)
    if REDIRECT_INTO_TICKETS.search(QUOTED.sub("", line)):
        return True
    for segment in shell.segments(line):
        tokens = shell.argv(segment)
        if not tokens:
            continue
        program = os.path.basename(tokens[0])
        writes = program in FILE_WRITERS or (program in IN_PLACE_EDITORS and any(t.startswith("-i") for t in tokens[1:]))
        if writes and any(TICKETS_DIR in t for t in tokens[1:]):
            return True
        nested = shell.program(tokens)
        if nested and depth < 3 and _writes_tickets(nested, depth + 1):
            return True
    return False


def _over_budget(needed, spent, budget):
    left = max(budget - spent, 0.0)
    head = (f"Spend gate (autonomous run): this needs {spend._usd(needed)}, and today's spend is {spend._usd(spent)} of the "
            f"{spend._usd(budget)} daily budget, leaving {spend._usd(left)}." if budget > 0 else
            f"Spend gate (autonomous run): this needs {spend._usd(needed)}, and no daily budget is set, so this run spends nothing.")
    return (f"{head} Do not ask the user and do not stop for this. First look for a cheaper way to get what the work needs within "
            f"{spend._usd(left)}: fewer keywords or pages, `--stale-days` to reuse data already fetched, the optional calls dropped. "
            "If none fits, do it without paid calls, from free sources, and say in your report what the paid data would have added.")


def _changes_budget(command):
    for tokens in shell.commands(command):
        name, rest = shell.script(tokens)
        if name == "guard.py" and rest[:2] == ["spend", "daily-budget"] and len(rest) > 2:
            return True
    return False


def _autonomous(event):
    try:
        return autonomy.active_run(event.agent, event.session) is not None
    except Exception:
        return False


def check(event, command, guard_cli):
    """(action, message) for a command that runs a spend-gated script and needs the user's approval, else None."""
    tampering = _touches_tickets(event, command)
    if tampering:
        return "deny", tampering
    if not command:
        return None
    if _changes_budget(command) and _autonomous(event):
        return "deny", BUDGET_LOCKED
    workdir = shell.workdir(command, event.cwd)
    calls = [found for tokens in shell.commands(command) if (found := _gated_script(shell.without_redirects(tokens), workdir or event.cwd or "."))]
    if not calls:
        return None
    if workdir is None:
        return "deny", UNKNOWN_DIR
    autonomous = _autonomous(event)
    needs = []
    for prefix, path, args in calls:
        if any(UNRESOLVED.search(a) for a in args):
            return "deny", SPELL_OUT
        priced = _price(prefix, path, args, workdir, autonomous)
        if isinstance(priced, str):
            return "deny", priced
        if not priced or not spend.needs_approval(priced):
            continue
        ticket_id = spend.key(path, args, workdir)
        held = spend.ticket(ticket_id)
        if held and held["status"] == "approved" and held["usd"] + spend.CENT >= priced["usd"]:
            continue
        if spend.covered(priced):
            spend.open_ticket(ticket_id, priced, "approved")
            continue
        needs.append((ticket_id, priced))
    if not needs:
        return None
    if not any(p.get("ask") for _, p in needs) and autonomous:
        needed = sum(p["usd"] for _, p in needs)
        detail = "; ".join(spend.describe(p) for _, p in needs)
        charged, spent, budget = spend.reserve_within_daily_budget(needed, detail, [ticket_id for ticket_id, _ in needs])
        if not charged:
            return "deny", _over_budget(needed, spent, budget)
        for ticket_id, priced in needs:
            spend.open_ticket(ticket_id, priced, "approved", charged=True)
        return None
    listed = "\n".join(f"- {spend.describe(p)}" for _, p in needs)
    for ticket_id, priced in needs:
        spend.open_ticket(ticket_id, priced, "pending")
    ids = " ".join(ticket_id for ticket_id, _ in needs)
    return "deny", (f"Spend gate: this command needs the user's approval.\n{listed}\n"
                    f"Tell the user what it does and costs, and stop. The user approves by sending a message that starts with:\n   ok {ids}\n"
                    f"or, in their own terminal, with `{guard_cli} spend approve <id>`. Then run the same command again, unchanged. "
                    "Never type the approval yourself or route around this gate.")


def approve_from_prompt(prompt):
    """Approve the tickets a user prompt names in a leading `spend ok <id> ...`; a message describing what was approved."""
    found = APPROVAL.match((prompt or "").strip())
    if not found:
        return None
    lines = []
    for ticket_id in found.group(1).split():
        held = spend.ticket(ticket_id.lower())
        if not held:
            lines.append(f"- {ticket_id}: no open spend ticket (expired or already used); run the command again to price it")
            continue
        spend.approve(ticket_id.lower())
        lines.append(f"- {ticket_id}: approved {spend.describe(held)}")
    return "Spend gate, the user's approvals:\n" + "\n".join(lines) + "\nRun each approved command again, unchanged."
