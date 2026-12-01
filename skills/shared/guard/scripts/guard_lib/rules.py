"""Guard's hard rules. Each hook event returns (action, message); the shared hook runtime renders it per agent."""
import glob
import os
import pathlib
import re
import shlex
import subprocess
import sys
import time

from . import autonomy, pr, quota, sentinel, shell, skills, spending, state, verifiers

PASS = ("pass", None)
SLASH = re.compile(r"^\s*/([a-z0-9][a-z0-9-]*)\b")
PRINCIPLE_FILE = re.compile(r"references/principles/([a-z0-9-]+)\.md$")
SKILL_FILE = re.compile(r"(?:^|/)([a-z0-9][a-z0-9-]*)/SKILL\.md$")
READ_TOOLS = {"read", "read_file", "view", "readfile"}
READERS = {"cat", "head", "tail", "less", "more", "bat", "nl", "sed"}
SHELL_SPLIT = re.compile(r"&&|\|\||;|\||\n")
ASSIGNMENT = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=")
FOR_LOOP = re.compile(r"\bfor\s+([A-Za-z_][A-Za-z0-9_]*)\s+in\s+([^;]+?)\s*;\s*do\b")
VARIABLE = re.compile(r"\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?")
SALVO_RUN = re.compile(r"salvo\.py['\"]?\s+run\b")
FILL = re.compile(r"<[^<>\n]* [^<>\n]*>")
STDIN_FILE = re.compile(r"<\s*([^\s<>|;&]+)")
DETACHED = re.compile(r"\bnohup\b|(?<![&|<>])&(?![&>])")
HEREDOC = re.compile(r"<<-?\s*(['\"]?)(\w+)\1[^\n]*\n.*?\n\s*\2\b", re.S)
QUOTED = re.compile(r"'[^']*'|\"(?:[^\"\\]|\\.)*\"")
SALVO_DETACHED = ("salvo runs every model and blocks until all finish. Detaching it with nohup or a trailing & hides it from the "
                  "harness, so nothing notifies you when it ends. Run the same command without nohup or & in a background tool call "
                  "(Claude Code: Bash with run_in_background) and wait for its completion notification.")

VERIFY_RUN = re.compile(r"verify\.py\b.*\b(?:rerun|dryrun)\b")
VERIFY_OUTPUT = re.compile(r"(?:re|dry)run\w*\.[\w.]+$", re.I)
BRACKETED = re.compile(r"\[([^\]\\])\]")
VERIFY_POLL_DENIED = ("Do not poll for a verify.py rerun or dryrun to finish. Run it in a background tool call (Claude Code: Bash with "
                      "run_in_background) and end the turn or do other work: the completion notification arrives on its own.")
PROCESS_MATCHERS = {"pgrep", "pkill"}
MATCHER_VALUED = {"-d", "-F", "-g", "-G", "-J", "-M", "-N", "-P", "-s", "-t", "-u", "-U", "--signal", "--delimiter", "--pgroup",
                  "--group", "--parent", "--session", "--terminal", "--euid", "--uid", "--pidfile", "--ns", "--nslist", "--runstates",
                  "--cgroup", "--env"}
FULL_MATCH = re.compile(r"-[A-Za-z]*f[A-Za-z]*$")
SELF_MATCH_DENIED = ("`{tool} -f {pattern}` matches the shell that runs this command, because that shell's command line holds the "
                     "pattern, so a wait on it never ends and a kill hits the shell itself. Wait on a marker the job itself writes, or "
                     "run the job in a background tool call and take its completion notification; to match only another process, "
                     "bracket one character of the pattern, as in `[v]erify.py`.")

POLL_LOOP = re.compile(r"\b(while|until|for)\b")
POLL_SLEEP = re.compile(r"\bsleep\b|select\s*\(\s*undef|Start-Sleep")
POLL_TARGET = re.compile(r"/tasks/[\w.-]+\.output|stop_reason|end_turn")
POLLING_DENIED = ("Do not wait for a subagent by polling. A subagent finishes with a SubagentHandback tool call (stop_reason tool_use), "
                  "so a loop that greps for end_turn never matches and runs to its cap. ")
POLLING_WAIT = "Its hand-back arrives on its own as a message, so end the turn or do other work."
SPAWN_TOOLS = {"agent", "task"}
LEFTOVERS_TIMEOUT = 30
LEFTOVERS_DENIED = ("Processes from earlier delegates or tasks are still running. Spawning another agent on top of them hides which one "
                    "caused any later problem and burns the machine. Stop them, then spawn again.\n")
BACKGROUND_DENIED = ("A subagent cannot run an agent in the background: when your turn ends, the harness kills your background children "
                     "mid-work. Run it in the foreground; for parallel work, put several foreground Agent calls in one message.")
TODO_CLI = re.compile(r"guard\.py['\"]?\s+(?:todo\b|\"\$@\")")
HANDBACK_TOOLS = {"subagenthandback"}
EXIT_CODE = re.compile(r"^\s*(?:Error:\s*)?Exit code:?\s*(\d+)\b")
EXIT_KEYS = ("exit_code", "exitCode", "returncode", "exit_status")
# The close step of a playbook is the item that names land's CLI, where the pull request opens (`land.py next`). A skill
# whose steps name none falls back to the item that names the open-pr skill.
LAND_CLI = "../land/scripts/land.py"
OPEN_PR = "../open-pr/SKILL.md"
DELEGATES_END_DENIED = ("Only the lead ends a delegate: report the delegates that hold you to the lead, which checks them and "
                        "ends the ones it confirmed gone.")
RERUN_DENIED = ("A fix group is still working; rerun once every group has handed back, so one run grades every fix. Still running: {ids}. "
                "A delegate that is denied this stops and reports it to the lead instead of retrying; the lead checks them with "
                "`guard.py delegates` and ends one it confirmed gone with `guard.py delegates end <id> --reason`.")
OWN_LIST = ("You are a subagent, and guard keeps your todo list apart from your lead's, so your items never land in its list and "
            "only your own list holds your turn. Add `--agent {agent_id}` to every guard todo command, after `--session`:\n"
            "   {cmd} todo from <skill> {sess}")


def expand(text, variables):
    """Substitute $NAME from assignments earlier in the same command, then from the environment."""
    return VARIABLE.sub(lambda m: variables.get(m.group(1), os.environ.get(m.group(1), m.group(0))), text)
CODE = re.compile(r"```.*?```|`[^`\n]*`", re.S)
QUESTION_END = re.compile(r"[?？]\s*\**\s*$")
IDLE_LIMIT = 3
HEADLESS = re.compile(r"(^|/)claude\b.*\s(-p|--print)\b|(^|/)codex\s+exec\b")
LOCAL_WORK = {"shell", "subagent", "monitor", "workflow"}
UNWATCHED = ("Background work is in flight ({work}) and no silence sentinel watches it, so a job that hangs without a sound "
             "would never reach you. Start it as a background job of your own (Claude Code: Bash with run_in_background), then "
             "end the turn:\n   {command}\nIt costs nothing while every job progresses, and it exits with a report when one goes "
             "silent; time only ever asks you, it never stops a job. To wait on something outside this machine, such as CI, "
             "run the sentinel skill's `change` or `until` instead of a polling loop.")
HANDED_BACK = ("These delegates handed back, but their work still runs, holding the machine and hiding which job causes a later "
               "problem:\n{work}\nStop each with your agent's task-stop tool (Claude Code: TaskStop with the id), then end the turn.")


def headless():
    """Whether this hook runs under a non-interactive agent (`claude -p`, `codex exec`). Measured with claude -p: it waits for
    the background shells and subagents its stop payload lists and resumes the lead with their results, but it exits when
    the turn ends with only a scheduled cron left, and it does not wait for a shell a delegate left after its hand-back."""
    if os.environ.get("GUARD_HEADLESS"):
        return os.environ["GUARD_HEADLESS"] == "1"
    if not sentinel.modules():
        return False
    procs, _ = sentinel.modules()
    try:
        rows = procs.table()
    except procs.Unseen:
        return False
    return any(HEADLESS.search(rows[pid].command) for pid in procs.ancestors(rows, os.getpid()))


def cli(event):
    script = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "guard.py")
    flags = f"--session {shlex.quote(f'{event.agent}:{event.session}')}"
    return f"python3 {shlex.quote(script)}", flags + (f" --agent {shlex.quote(event.agent_id)}" if event.agent_id else "")


def handle(event):
    if not event.session:
        return PASS
    if event.kind == "prompt":
        approved = spending.approve_from_prompt(event.prompt)
        decision = on_prompt(event)
        if not approved:
            return decision
        if decision[0] == "context":
            return "context", f"{approved}\n\n{decision[1]}"
        return ("context", approved) if event.can_inject else ("note", approved)
    if event.kind == "subagent_start" and event.agent_id:
        delegate_starts(event)
        return PASS
    if event.kind == "pre_tool":
        if event.agent_id:
            delegate_acts(event)
        else:
            resumes(event)
        return on_pre_tool(event)
    if event.kind == "post_tool":
        return on_post_tool(event)
    if event.kind == "post_tool_failure":
        note_limits(event)
        return PASS
    if event.kind == "stop" and not event.agent_id:
        if not event.waiting_on_background:
            delegates_end(event)
        return on_stop(event)
    if event.kind in ("stop", "subagent_stop") and event.agent_id:
        decision = on_subagent_stop(event)
        if decision == PASS and not event.waiting_on_background:
            delegates_end(event, {event.agent_id})
            hands_back(event, "stop")
        return decision
    return PASS


def active_hold(event):
    """The stopping agent's own `todo hold` while it lasts, else None."""
    if not event.session or not state.exists(event.agent, event.session):
        return None
    return state.held(state.own_list(state.load(event.agent, event.session), event.agent_id))


def delegate_starts(event):
    """A SubagentStart: this agent is a delegate, and from now on only started agents are; a resumed one has not handed back."""
    with state.update(event.agent, event.session) as data:
        data["starts_seen"] = True
        now = time.time()
        data.setdefault("delegates", {})[event.agent_id] = {"since": now, "last": now, "running": True, "via": "start"}
        data.get("handed_back", {}).pop(event.agent_id, None)
        data.get("handed_back_via", {}).pop(event.agent_id, None)


def hands_back(event, via):
    """A delegate's report reached its lead: its SubagentHandback call went through (via "tool"), or its stop did
    (via "stop")."""
    with state.update(event.agent, event.session) as data:
        data.setdefault("handed_back", {})[event.agent_id] = time.time()
        data.setdefault("handed_back_via", {})[event.agent_id] = via


def note_background(event):
    """Remember which delegate started each background task, and which delegates handed back with the hand-back tool."""
    response = event.tool_response if isinstance(event.tool_response, dict) else {}
    if not event.agent_id:
        return
    if (event.tool or "").lower() in HANDBACK_TOOLS and response.get("success") is True:
        hands_back(event, "tool")
    elif isinstance(task := response.get("backgroundTaskId"), str):
        with state.update(event.agent, event.session) as data:
            data.setdefault("launched", {})[task] = event.agent_id


def resumes(event):
    """The lead sends a message to a delegate that handed back: it runs again, so its work is no longer left over."""
    if not state.exists(event.agent, event.session) or not isinstance(event.tool_input, dict):
        return
    handed = state.load(event.agent, event.session).get("handed_back", {})
    named = {v for v in event.tool_input.values() if isinstance(v, str)} & set(handed)
    if named:
        with state.update(event.agent, event.session) as data:
            for agent_id in named:
                data.get("handed_back", {}).pop(agent_id, None)
                data.get("handed_back_via", {}).pop(agent_id, None)


def delegate_acts(event):
    """Note a delegate's latest tool call; one whose stop went through but that acts again was resumed and runs again.
    Without SubagentStart in the session, the first tool call is the start."""
    now = time.time()
    data = state.load(event.agent, event.session) if state.exists(event.agent, event.session) else {}
    known = data.get("delegates", {}).get(event.agent_id)
    if data.get("starts_seen") and not (known and known.get("via") == "start"):
        return
    if known and known.get("running") and now - known.get("last", known["since"]) < 60:
        return
    with state.update(event.agent, event.session) as data:
        delegate = data.setdefault("delegates", {}).setdefault(event.agent_id, {"since": now})
        delegate["running"] = True
        delegate["last"] = now


def delegates_end(event, ids=None):
    """Mark these subagents, or all of them, no longer running: a lead stop with no background work outlives every delegate."""
    if not state.exists(event.agent, event.session):
        return
    data = state.load(event.agent, event.session)
    ending = [i for i, d in data.get("delegates", {}).items() if d.get("running") and (ids is None or i in ids)]
    if not ending:
        return
    with state.update(event.agent, event.session) as data:
        for agent_id in ending:
            data["delegates"][agent_id]["running"] = False


def running_since(event):
    """When the earliest subagent still running, other than the caller, began; its processes may be any started since."""
    if not state.exists(event.agent, event.session):
        return None
    starts = [d["since"] for i, d in state.live_delegates(state.load(event.agent, event.session)).items() if i != event.agent_id]
    return min(starts) if starts else None


def todo_hint(skill, event):
    cmd, sess = cli(event)
    return f"""Decide the todo list before any other tool call, because the {skill} skill you are about to follow has steps. Copy them in verbatim, then add task-specific items:
   {cmd} todo from {skill} {sess}
   {cmd} todo add "<item>" ["<item>" ...] {sess}
If this task needs no list, say why:
   {cmd} todo none {sess} --reason "<why>"
Before each item, print it with `todo show <n>`; resolve it as you go with `todo done <n> --token <token>` (the token `show` printed) or `todo skip <n> [<n> ...] --reason "..."`. The turn cannot end while an item is open, except to ask the user a question: mark the items that wait on the answer with `todo wait <n> [<n> ...] --reason "..."` first."""


def on_prompt(event):
    """A new prompt resets which skills still await a todo decision; a /skill with steps asks for one now."""
    prompt = event.prompt or ""
    m = SLASH.match(prompt)
    path = skills.find(m.group(1), event.cwd) if m else None
    if not path and not state.exists(event.agent, event.session):
        return PASS
    with state.update(event.agent, event.session) as data:
        data["todo_undecided"], data["todo_decided"], data["watch_blocks"] = None, [], 0
        state.reopen_waiting(data)
        if path and m.group(1) not in data["skills"]:
            data["skills"].append(m.group(1))
        ask = bool(path) and needs_decision(data, m.group(1), path)
        if ask:
            data["todo_undecided"] = m.group(1)
    return ("context", todo_hint(m.group(1), event)) if ask and event.can_inject else PASS


def needs_decision(data, skill, path):
    """A skill with steps needs a todo decision, unless this prompt already made one for it or its steps are listed."""
    if skill in data.get("todo_decided", []) or any(i["source"] == skill for i in state.unresolved(data)):
        return False
    return bool(skills.steps(path))


def files_read(event):
    """Paths the call read: the read tool's file, or file arguments of plain read commands. Edits and searches do not count."""
    inp = event.tool_input if isinstance(event.tool_input, dict) else {}
    if event.tool and event.tool.lower() in READ_TOOLS:
        return [v for k in ("file_path", "path", "absolute_path", "target_file") if isinstance(v := inp.get(k), str)]
    command = shell_command(event)
    if not command or "<<" in command:
        return []
    paths, variables = [], {}
    for name, items in FOR_LOOP.findall(command):
        variables[name] = items.strip()
    for segment in SHELL_SPLIT.split(command):
        segment = re.sub(r"^\s*(do|then)\s+", "", segment)
        try:
            tokens = shlex.split(segment)
        except ValueError:
            continue
        if tokens and tokens[0] == "export":
            tokens = tokens[1:]
        while tokens and (tokens[0] == "cd" or ASSIGNMENT.match(tokens[0])):
            if tokens[0] == "cd":
                tokens = tokens[2:]
                continue
            name, _, value = tokens.pop(0).partition("=")
            variables[name] = expand(value, variables)
        tokens = [w for t in tokens for w in expand(t, variables).split()]
        if not tokens or os.path.basename(tokens[0]) not in READERS:
            continue
        if tokens[0].endswith("sed") and "-n" not in tokens:
            continue
        for arg in tokens[1:]:
            if arg.startswith("-") or (tokens[0].endswith("sed") and re.fullmatch(r"[\d,$]*p", arg)):
                continue
            expanded = glob.glob(os.path.join(event.cwd or "", os.path.expanduser(arg))) if "*" in arg else []
            paths += expanded or [arg]
    return paths


def sweep_command(cwd):
    """verify's leftovers sweep, which adds its own places to the shared one's, else the shared leftovers skill's."""
    for name, script, command in (("verify", "verify.py", ["leftovers"]), ("leftovers", "leftovers.py", [])):
        found = skills.find(name, cwd)
        path = found.parent / "scripts" / script if found else None
        if path and path.is_file():
            return [str(path), *command]
    return None


def sweep_leftovers(event, *flags):
    """Run the leftovers sweep, sparing what a running delegate may own. Returns (exit code, output), or None when it cannot run, which is logged and never blocks the agent."""
    command = sweep_command(event.cwd)
    if not command:
        return skipped("the leftovers skill is not installed")
    since = running_since(event)
    if since is not None:
        flags = (*flags, "--running-since", f"{since:.3f}")
    if event.agent and event.session:
        flags = (*flags, "--session", f"{event.agent}:{event.session}")
    try:
        r = subprocess.run([sys.executable, *command, *flags], cwd=event.cwd, capture_output=True, text=True, timeout=LEFTOVERS_TIMEOUT)
    except (OSError, subprocess.SubprocessError) as e:
        return skipped(f"{type(e).__name__}: {e}")
    output = (r.stdout + r.stderr).strip()
    if r.returncode not in (0, 1):
        return skipped(f"the sweep exited {r.returncode}: {output[-300:]}")
    return r.returncode, output


def skipped(why):
    try:
        state.HOME.mkdir(parents=True, exist_ok=True)
        with open(state.HOME / "errors.log", "a") as f:
            f.write(f"{time.strftime('%Y-%m-%d %H:%M:%S')} leftovers sweep skipped: {why}\n")
    except OSError:
        pass
    return None


def on_post_tool(event):
    note_background(event)
    if (event.tool or "").lower() == "taskstop":
        stopped = event.tool_input.get("task_id") if isinstance(event.tool_input, dict) else None
        if stopped:
            delegates_end(event, {stopped})
        swept = sweep_leftovers(event, "--kill")
        return ("context", swept[1]) if swept and swept[1] and event.can_inject else PASS
    note_limits(event)
    loaded, read, invoked = [], [], set()
    if event.tool and event.tool.lower() == "skill" and isinstance(event.tool_input, dict) and event.tool_input.get("skill"):
        loaded.append(event.tool_input["skill"].split(":")[-1])
        invoked.add(loaded[-1])
    for path in files_read(event):
        if (m := SKILL_FILE.search(path)) and skills.followed(path, event.cwd):
            loaded.append(m.group(1))
        if m := PRINCIPLE_FILE.search(path):
            read.append(m.group(1))
    if not loaded and not read and not state.exists(event.agent, event.session):
        return PASS
    with state.update(event.agent, event.session) as data:
        own = data.get("agents", {}).get(event.agent_id) if event.agent_id else data
        if own is not None:
            own["activity"] = own.get("activity", 0) + 1
        for name in loaded:
            if name not in data["skills"]:
                data["skills"].append(name)
            path = skills.find(name, event.cwd)
            cited = name not in invoked and any(name in skills.SKILL_REF.findall(i["text"]) for i in state.open_items(data))
            if not data.get("todo_undecided") and not event.agent_id and not cited and path and needs_decision(data, name, path):
                data["todo_undecided"] = name
        for name in read:
            if name not in data["principles_read"]:
                data["principles_read"].append(name)
    return PASS


def note_limits(event):
    """Record a usage limit that a headless codex or claude run from the shell failed on, so every session hands that
    agent's work on. Nothing else is scanned: a subagent's result or a log that quotes a limit message is not a limit."""
    command = shell_command(event)
    agents = quota.runs_agent(command) if command else set()
    if not agents or not failed(event):
        return
    for agent, until, source in quota.scan("\n".join(strings(event.tool_response))):
        if agent in agents:
            try:
                quota.record(agent, until, source)
            except OSError:
                pass


def failed(event):
    """Whether the shell command exited non-zero: a failure event, or an exit code its result states."""
    if event.kind == "post_tool_failure":
        return True
    response = event.tool_response
    if isinstance(response, dict):
        for key in EXIT_KEYS:
            if str(response.get(key, "")).lstrip("-").isdigit():
                return int(response[key]) != 0
        response = next((v for v in response.values() if isinstance(v, str) and EXIT_CODE.match(v)), None)
    found = EXIT_CODE.match(response) if isinstance(response, str) else None
    return bool(found and int(found.group(1)) != 0)


def strings(value):
    if isinstance(value, str):
        return [value]
    if isinstance(value, dict):
        return [s for v in value.values() for s in strings(v)]
    if isinstance(value, list):
        return [s for v in value for s in strings(v)]
    return []


def on_pre_tool(event):
    command = shell_command(event) or ""
    if detached_salvo(command):
        return "deny", SALVO_DETACHED
    if polls_verify_run(command):
        return "deny", VERIFY_POLL_DENIED
    matcher = self_matching_pattern(command)
    if matcher:
        return "deny", SELF_MATCH_DENIED.format(tool=matcher[0], pattern=shlex.quote(matcher[1]))
    prompt = outgoing_prompt(event, command)
    unfilled = unfilled_template(prompt, event.cwd)
    if unfilled:
        return "deny", ("This subagent prompt comes from a skill's prompt template but still holds unfilled placeholders: "
                        + ", ".join(unfilled) + ". Fill each one, then send it again.")
    spawn = (event.tool or "").lower() in SPAWN_TOOLS
    if spawn and event.agent_id and isinstance(event.tool_input, dict) and event.tool_input.get("run_in_background") is True:
        return "deny", BACKGROUND_DENIED
    if event.agent_id and runs_todo(command) and not re.search(rf"--agent[ =]['\"]?{re.escape(event.agent_id)}(?![\w-])", command):
        cmd, sess = cli(event)
        return "deny", OWN_LIST.format(agent_id=event.agent_id, cmd=cmd, sess=sess)
    if event.agent_id and any(rest[:2] == ["delegates", "end"] for rest in shell.invocations(command, "guard.py")):
        return "deny", DELEGATES_END_DENIED
    stalled = quota.spawn_problem(command, event.cwd, event.agent) if command else None
    if stalled:
        return "deny", stalled
    out_of_order = order_problem(event, command)
    if out_of_order:
        return "deny", out_of_order
    spent = verifiers.over_budget(prompt)
    if spent:
        return "deny", spent
    paid = spending.check(event, command, cli(event)[0])
    if paid:
        return paid
    if spawn:
        swept = sweep_leftovers(event)
        if swept and swept[0] == 1:
            return "deny", LEFTOVERS_DENIED + swept[1]
        if not event.agent_id:
            with state.update(event.agent, event.session) as data:
                data["spawned"] = data.get("spawned", 0) + 1
    if not state.exists(event.agent, event.session):
        return PASS
    data = state.load(event.agent, event.session)
    if data.get("spawned") and not event.agent_id and polls_for_subagent(command):
        return "deny", POLLING_DENIED + POLLING_WAIT
    skill = data.get("todo_undecided")
    if skill and not event.agent_id and not decides(command) and not reads_a_skill(event):
        return "deny", todo_hint(skill, event)
    if "gh" not in command or "open-pr" not in data["skills"]:
        return PASS
    found = pr.problems(command, event.cwd)
    if not found:
        return PASS
    return "deny", "The open-pr skill's PR rules reject this command:\n- " + "\n- ".join(found) + "\nFix the command and run it again."


def decides(command):
    """Whether the command runs guard's todo CLI or autorun's start or mode, as a command and not as text."""
    return (any(rest[:1] == ["todo"] for rest in shell.invocations(command, "guard.py"))
            or any(rest[:1] in (["start"], ["mode"]) for rest in shell.invocations(command, "autorun.py")))


def order_problem(event, command):
    """Why a command is early for the flow: a rerun while fix groups still work, or a PR before the close step."""
    rerun = any(rest[:1] == ["rerun"] for rest in shell.invocations(command, "verify.py"))
    create = (any(rest[:2] == ["pr", "create"] for rest in shell.invocations(command, "gh"))
              or any(next((a for a in rest if not a.startswith("-") and not _land_session_value(rest, a)), None) == "next"
                     for rest in shell.invocations(command, "land.py")))
    if not (rerun or create) or not state.exists(event.agent, event.session):
        return None
    data = state.load(event.agent, event.session)
    working = sorted(i for i in state.live_delegates(data) if i != event.agent_id)
    if rerun and working:
        return RERUN_DENIED.format(ids=", ".join(working))
    if create:
        for closing in close_steps(data["todo"]):
            early = [i for i in state.unresolved(data) if i["source"] == closing["source"] and i["n"] < closing["n"]]
            if early:
                cmd, sess = cli(event)
                return (f"The PR opens in item {closing['n']} ({closing['title']}), the close step, and earlier steps are unresolved: "
                        + ", ".join(f"{i['n']}. {i['title']}" for i in early)
                        + f". Resolve them first (`{cmd} todo show <n> {sess}`, then `todo done <n> --token <token>` with the token it prints, "
                        "or `todo skip <n> --reason` for a step that allows it), then land it.")
    return None


def _land_session_value(rest, word):
    """Whether `word` is the value of land.py's `--session` option, which may come before its verb."""
    return any(a == "--session" and b is word for a, b in zip(rest, rest[1:]))


def close_steps(todo):
    """The item of each skill in the list where its pull request opens."""
    from_skills = [i for i in todo if i["source"]]
    landing = [i for i in from_skills if LAND_CLI in i["text"]]
    landed = {i["source"] for i in landing}
    return landing + [i for i in from_skills if OPEN_PR in i["text"] and i["source"] not in landed]


def runs_todo(command):
    """Whether the command runs guard's todo CLI, directly or through a shell function passing "$@"; text in a heredoc or quotes does not."""
    bare = QUOTED.sub(lambda m: m.group(0) if m.group(0) == '"$@"' else "", HEREDOC.sub("", command))
    return bool(TODO_CLI.search(bare))


def polls_for_subagent(command):
    """A loop that sleeps and reads a task's output or a turn's end inside the loop itself; reading a task's output after
    the loop has ended, as a wait for a server's port might, polls nothing."""
    loop = POLL_LOOP.search(command)
    if not loop:
        return False
    end = command.rfind("done")
    region = command[loop.start():end] if end > loop.start() else command[loop.start():]
    return bool(POLL_SLEEP.search(region) and POLL_TARGET.search(region))


def polls_verify_run(command):
    """Whether a while or until loop with a sleep waits on a verify.py rerun or dryrun: a command that decides whether the
    loop ends (its condition, or a body command chained to a break) names its process, by text another command matches, or
    its output file, by name or by the redirect that wrote it. A body command that only mentions one decides nothing."""
    outputs = set()
    for tokens in shell.commands(command):
        name, rest = shell.script(tokens)
        if name == "verify.py" and rest[:1] in (["rerun"], ["dryrun"]):
            outputs |= set(redirect_targets(rest))
    for loop in shell.loops(command):
        if not any(os.path.basename(tokens[0]) == "sleep" for tokens in loop.condition + loop.body):
            continue
        for tokens in loop.deciding():
            if shell.script(tokens)[0] == "verify.py":
                continue
            args = tokens[1:]
            if VERIFY_RUN.search(BRACKETED.sub(r"\1", " ".join(args)).replace("\\", "")):
                return True
            if any(arg in outputs or VERIFY_OUTPUT.search(os.path.basename(arg)) for arg in args):
                return True
    return False


def redirect_targets(tokens):
    targets = []
    for i, token in enumerate(tokens):
        found = shell.REDIRECT.match(token)
        if found and ">" in token:
            targets.append(found.group(1) or (tokens[i + 1] if i + 1 < len(tokens) else ""))
    return [t for t in targets if t]


def self_matching_pattern(command):
    """(pgrep or pkill, pattern) for a full-command-line match whose pattern matches the command line that holds it."""
    for tokens in shell.commands(command):
        tool = os.path.basename(tokens[0])
        if tool not in PROCESS_MATCHERS:
            continue
        full, patterns, rest = False, [], tokens[1:]
        while rest:
            token = rest.pop(0)
            if token == "--":
                patterns += rest
                break
            if redirect := shell.REDIRECT.match(token):
                rest = rest if redirect.group(1) else rest[1:]
            elif token in MATCHER_VALUED:
                rest = rest[1:]
            elif token == "--full" or FULL_MATCH.match(token):
                full = True
            elif not token.startswith("-"):
                patterns.append(token)
        for pattern in patterns if full else []:
            try:
                hit = re.search(pattern, command) is not None
            except re.error:
                hit = pattern in command
            if hit:
                return tool, pattern
    return None


def outgoing_prompt(event, command):
    inp = event.tool_input if isinstance(event.tool_input, dict) else {}
    if isinstance(inp.get("prompt"), str):
        return inp["prompt"]
    if not SALVO_RUN.search(command):
        return ""
    found = STDIN_FILE.search(HEREDOC.sub("", command))
    if not found:
        return ""
    path = os.path.join(event.cwd or ".", os.path.expanduser(found.group(1)))
    try:
        with open(path, encoding="utf-8") as f:
            return f.read()
    except OSError:
        return ""


def prompt_templates(cwd):
    found = []
    for root in skills.roots(cwd):
        for path in glob.glob(str(root / "*" / "references" / "*-prompt.md")):
            try:
                text = pathlib.Path(path).read_text(encoding="utf-8")
            except OSError:
                continue
            blocks = text.split("```")
            if len(blocks) < 3:
                continue
            block = blocks[1].split("\n", 1)[-1]
            marker = next((line.strip() for line in block.splitlines() if line.strip()), "")
            fills = sorted(set(FILL.findall(block)))
            if marker and fills:
                found.append((marker, fills))
    return found


def unfilled_template(text, cwd):
    if not text:
        return []
    left = []
    for marker, fills in prompt_templates(cwd):
        if marker in text:
            left += [fill for fill in fills if fill in text and fill not in left]
    return left


def detached_salvo(command):
    bare = QUOTED.sub("", HEREDOC.sub("", command))
    return bool(SALVO_RUN.search(bare) and DETACHED.search(bare))


def reads_a_skill(event):
    if (event.tool or "").lower() == "skill":
        return True
    return any(SKILL_FILE.search(p) for p in files_read(event))


def shell_command(event):
    if not isinstance(event.tool_input, dict):
        return None
    for k in ("command", "cmd", "commandLine"):
        v = event.tool_input.get(k)
        if isinstance(v, list):
            return shell.line(v)
        if isinstance(v, str):
            return v
    return None


def em_dash(message):
    prose = CODE.sub("", message or "")
    return "—" in prose


def on_stop(event):
    message = event.last_message or ""
    problems = []
    if em_dash(message):
        problems.append("Your reply uses an em dash. Rewrite it without one; a period or comma usually reads best.")
    known = state.exists(event.agent, event.session)
    data = state.load(event.agent, event.session) if known else state.fresh()
    background = list(filter(None, [handed_back_work(event, data), unwatched_work(event, data)]))
    if known:
        sources = {i["source"]: i["source_path"] for i in data["todo"] if i["source"] and i["source_path"]}
        needs_reply = [name for name, path in sources.items() if "../reply/SKILL.md" in (skills.read(path) or "")]
        if needs_reply and data["todo"] and not state.unresolved(data) and "reply" not in data["skills"]:
            problems.append(f"The `{needs_reply[0]}` skill asks for its reply per the reply skill. Read `../reply/SKILL.md` beside it and write the reply that way.")
        problems += open_item_problems(event, message, data, others=bool(problems))
    problems += background
    return ("block", "\n\n".join(problems)) if problems else PASS


def handed_back_work(event, data):
    """Why the lead's turn cannot end: work of a delegate that already handed back is still in flight. Only an agent whose
    stop payload lists the in-flight work can show it. A delegate whose turn ended without the hand-back tool while it is
    itself still in flight stopped to wait on its own work and resumes when that ends, so its work is not left over."""
    handed, via, launched = data.get("handed_back", {}), data.get("handed_back_via", {}), data.get("launched", {})
    tasks = [task for task in event.background_tasks or [] if isinstance(task, dict)]
    waiting = {task.get("id") for task in tasks if task.get("type") == "subagent" and via.get(task.get("id")) == "stop"}
    left = [(task, owner) for task in tasks
            for owner in [task.get("id") if task.get("id") in handed else launched.get(task.get("id"))]
            if owner in handed and owner not in waiting]
    if not left:
        return None
    work = "\n".join(f"   {task['id']}: {task.get('type', 'task')} {' '.join(str(task.get('command') or task.get('description') or '').split())[:120]}"
                     + (f", of delegate {owner}" if owner != task["id"] else "") for task, owner in left)
    return HANDED_BACK.format(work=work)


def unwatched_work(event, data):
    """Why the lead's turn cannot end: local background work is in flight and no silence sentinel of the session watches
    it. A sentinel job wakes the lead on its own, so it needs no watching. Where the stop payload lists no in-flight work,
    or the sentinel skill is not installed, nothing is asked; in a non-interactive session a silence sentinel left with
    nothing to watch is stopped instead, because the session would wait on it forever."""
    local = [t for t in event.background_tasks or [] if isinstance(t, dict) and t.get("type") in LOCAL_WORK]
    if not local or not sentinel.modules() or sentinel.unavailable(event.agent, event.session):
        return None
    procs, _ = sentinel.modules()
    watched = [t for t in local if not sentinel.runs_sentinel(t.get("command"))]
    if not watched:
        if headless() and any(sentinel.runs_sentinel(t.get("command"), "silence") for t in local):
            sentinel.stop_silence(event.agent, event.session)
        return None
    try:
        if any(sentinel.runs_sentinel(t.get("command"), "silence") for t in local) or sentinel.silence_alive(event.agent, event.session):
            if data.get("watch_blocks"):
                with state.update(event.agent, event.session) as d:
                    d["watch_blocks"] = 0
            return None
    except procs.Unseen:
        return None
    with state.update(event.agent, event.session) as d:
        d["watch_blocks"] = blocks = d.get("watch_blocks", 0) + 1
    if blocks > IDLE_LIMIT:
        return None
    names = ", ".join(" ".join(str(t.get("command") or t.get("description") or t.get("id")).split())[:60] for t in watched[:3])
    more = f" and {len(watched) - 3} more" if len(watched) > 3 else ""
    return UNWATCHED.format(work=names + more, command=sentinel.silence_command(event.agent, event.session))


def on_subagent_stop(event):
    """A subagent's turn holds on its own list, never the lead's."""
    if not state.exists(event.agent, event.session):
        return PASS
    problems = open_item_problems(event, event.last_message or "", state.load(event.agent, event.session), others=False)
    return ("block", "\n\n".join(problems)) if problems else PASS


def open_item_problems(event, message, data, others):
    """Why the turn cannot end while this agent's own list has open items; others says whether other problems block it already."""
    own = state.own_list(data, event.agent_id)
    items = state.open_items(own)
    if not items or state.held(own):
        return []
    problems = []
    if not others and event.waiting_on_background and not event.background_tasks and headless():
        problems.append("This session is non-interactive: it waits for the background tasks it runs, but it exits when the turn "
                        "ends with only a scheduled cron left, so the cron never fires. Do that work in this turn, finish the "
                        "open items, then end the turn.")
    asking = bool(QUESTION_END.search(CODE.sub("", message).strip()))
    if not others and not problems and (asking or event.waiting_on_background):
        return []
    with state.update(event.agent, event.session) as d:
        own = state.own_list(d, event.agent_id)
        idle = own.get("activity", 0) == own.get("activity_at_block", -1)
        own["idle_blocks"] = own.get("idle_blocks", 0) + 1 if idle else 0
        own["activity_at_block"] = own.get("activity", 0)
        idle_blocks = own["idle_blocks"]
    mandatory = [i for i in items if i["mandatory"]]
    if idle_blocks < IDLE_LIMIT or mandatory:
        cmd, sess = cli(event)
        lines = ["The todo list has open items:"] + [f"   {i['n']}. {i['title']}" for i in items]
        problems.append("\n".join(lines) + f"\nDo each one and mark it `{cmd} todo done <n> --token <token> {sess}` (an item from a skill takes the token `todo show <n>` prints), or skip it with `{cmd} todo skip <n> {sess} --reason \"...\"`. To end the turn on a question only the user can answer, even one asked in plain text after they declined a question tool, first mark the items that wait on the answer with `{cmd} todo wait <n> {sess} --reason \"<what the user must answer>\"`; they reopen when the user replies.")
    if idle_blocks >= IDLE_LIMIT and mandatory:
        numbers = ", ".join(str(i["n"]) for i in mandatory)
        run = autonomy.active_run(event.agent, event.session)
        way_out = (f"record it as a dead end with `{autonomy.ask_command(run)} --kind dead-end ...`, which tells you how "
                   "the run ends as blocked with its report; then mark the item with `todo wait`" if run else
                   "ask the user a question that names the item and what blocks it")
        problems.append(f"Item(s) {numbers} are mandatory, so stopping repeatedly does not release them. If something outside your "
                        f"control keeps one from closing, {way_out}.")
    return problems
