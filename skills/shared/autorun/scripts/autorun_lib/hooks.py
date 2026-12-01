"""Autorun's hook decisions. Each handler returns (action, message); the hook-runtime skill renders it per agent."""
import os
import re
import shlex
import subprocess
import time

from . import policy, store

PASS = ("pass", None)
RUN_CONTROL = re.compile(r"\bpython3?\s+\S*autorun\.py['\"]?\s+(start|done|stop)\b")
MODE_DECISION = re.compile(r"autorun\.py['\"]?\s+(start|mode)\b|guard\.py['\"]?\s+todo\b")
PRE_TOOL_ALLOWS = {"claude"}  # agents whose pre-tool hook can grant a call; elsewhere the permission hook does
KINDS = "detail | choice | direction | irreversible | dead-end"
AUTORUN = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "autorun.py")


def cli():
    return f"python3 {shlex.quote(AUTORUN)}"


def ask_usage(run_id):
    return (
        f"{cli()} ask --run {run_id} --kind <{KINDS}> --question \"...\" "
        "[--option \"...\" ...] --pick \"<your answer>\" --why \"...\" --confidence <high|medium|low>"
    )


def root_briefing(run, trigger):
    return f"""Autonomous mode is on (run {run.id}, triggered by "{trigger}"). The user wants this finished without them. Load the `autorun` skill for the full protocol. In short:
1. First state a checkable done condition and record it:
   {cli()} start --run {run.id} --done "<condition>" [--check "<command that exits 0 only when done>"]
2. Never ask the user, in a question tool or in plain text. When you would ask, route it:
   {ask_usage(run.id)}
   It never waits for the user: it tells you what to proceed with, or that an irreversible action is left for them.
3. When the done condition holds: {cli()} done --run {run.id} --evidence "<proof>"
Stopping before that is blocked."""


def delegate_briefing(run):
    return f"""You are working inside an autonomous run ({run.id}). The user is not available to you. Never ask them, in a question tool or in plain text; finish your task. When you would ask, route it:
   {ask_usage(run.id)}
It never waits for the user. If it leaves an action for the user or records a dead end, finish what you can and say so in your final message."""


def mode_hint(skill, event):
    """The run-mode decision every skill invoked by /name gets, without carrying it. Tools stay gated until it is made."""
    session = f"--session {shlex.quote(f'{event.agent}:{event.session}')}"
    return (
        f"Decide the run mode before any other tool call, because the user invoked /{skill} and autonomous mode is off. "
        "Read their words. If they want this finished without them (they are stepping away, want it run until done, "
        "want to be called when it is done, or want no questions), start autonomous mode and load the `autorun` skill:\n"
        f"   {cli()} start {session} --done \"<condition>\" [--check \"<command>\"]\n"
        "Otherwise record that you will work interactively. A large task alone is not that signal:\n"
        f"   {cli()} mode interactive {session} --reason \"<why>\""
    )


def mode_gate(event):
    """Hold tool calls until the pending run-mode decision is made."""
    skill = store.undecided(event.agent, event.session)
    if not skill or event.agent_id:
        return PASS
    command = policy.shell_command(event.tool, event.tool_input) or ""
    if MODE_DECISION.search(command) or (event.tool or "").lower() == "skill" and (event.tool_input or {}).get("skill") == "autorun":
        return PASS
    return "deny", mode_hint(skill, event)


def ask_protocol(run, role):
    lead = "Autonomous mode is on, so questions do not go straight to the user." if role == "root" else delegate_briefing(run)
    return f"""{lead}
Classify the question and route it instead:
   {ask_usage(run.id)}
detail = a reversible execution detail. choice = picking among options. direction = product direction where a wrong call sends the whole output the wrong way. irreversible = cannot be undone. dead-end = you cannot make progress.
Always give your own best answer in --pick and an honest --confidence: only a high-confidence detail or choice proceeds without independent review. The command never waits for the user: it tells you what to proceed with."""


def notify(run, text):
    command = policy.config().get("notify")
    if command:
        try:
            subprocess.Popen(command, shell=True, env={**os.environ, "AUTORUN_MESSAGE": text, "AUTORUN_RUN": run.id},
                             stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
        except OSError:
            pass


def mark_briefed(run, session):
    with run.update() as d:
        if session not in d["briefed"]:
            d["briefed"].append(session)


def is_briefed(run, session):
    return session in run.data().get("briefed", [])


def handle(event):
    if event.kind == "prompt":
        return on_prompt(event)
    run, role = store.resolve(event.agent, event.session, event.cwd, event.agent_id)
    if not run:
        return mode_gate(event) if event.kind == "pre_tool" else PASS
    if event.kind == "pre_tool":
        return on_pre_tool(event, run, role)
    if event.kind == "post_tool":
        return on_post_tool(event, run, role)
    if event.kind == "stop":
        return on_stop(event, run, role)
    if event.kind == "subagent_stop":
        return on_stop(event, run, "subagent")
    if event.kind == "permission":
        return on_permission(event, run)
    if event.kind == "permission_denied":
        return on_permission_denied(event, run)
    return PASS


def on_prompt(event):
    run, role = store.resolve(event.agent, event.session, event.cwd, event.agent_id)
    prompt = event.prompt or ""
    if run and role == "root":
        if policy.exit_trigger(prompt):
            run.set_status("stopped")
            return "context", "Autonomous mode is off. Work normally and ask the user when you need to."
        if policy.is_system_prompt(prompt):
            return PASS
        done = run.data().get("done")
        return "context", f"Autonomous mode is still on (run {run.id}). Done condition: {done or 'not set yet, set it with start'}."
    if run:
        if is_briefed(run, event.session):
            return PASS
        mark_briefed(run, event.session)
        return "context", delegate_briefing(run)
    if os.environ.get("AUTORUN_DELEGATE"):
        return PASS
    trigger = policy.enter_trigger(prompt)
    store.clear_undecided(event.agent, event.session)
    if not trigger:
        skill = policy.skill_command(prompt, event.cwd)
        if skill and not policy.is_system_prompt(prompt):
            store.mark_undecided(event.agent, event.session, skill)
            return ("context", mode_hint(skill, event)) if event.can_inject else PASS
        return PASS
    table = store.processes()
    run = store.create_run(event.agent, event.session, event.cwd, trigger, prompt, store.hook_agent_proc(table))
    if not event.can_inject:
        return PASS
    mark_briefed(run, event.session)
    return "context", root_briefing(run, trigger)


def on_pre_tool(event, run, role):
    with run.update() as d:
        d["activity"] = d.get("activity", 0) + 1
    if role != "root" and RUN_CONTROL.search(policy.shell_command(event.tool, event.tool_input) or ""):
        return "deny", (f"You are a {role} in autonomous run {run.id}, and only the root session may start, replace the done condition of, "
                        "finish, or stop it. Finish your task and state in your final message what done means for it.")
    subject = policy.subject(event.tool, event.tool_input)
    if run.has_approval(subject):
        if event.agent in PRE_TOOL_ALLOWS and run.take_approval(subject):
            return "allow", None
        return PASS
    if policy.is_question_tool(event.tool):
        return "deny", ask_protocol(run, role)
    hit = policy.irreversible(event.tool, event.tool_input)
    if hit:
        if allowed_by_user(run, subject) and not policy.held_by_land(subject):
            return ("allow", None) if event.agent in PRE_TOOL_ALLOWS else PASS
        return "deny", held_message(run, hit, subject)
    return PASS


def held_message(run, hit, subject):
    """What a held irreversible call is told. A raw push, pull request, or merge that the land skill installed beside
    autorun denies in every mode is never routed to `ask`, because the one way a run lands is `land.py next`, which arms
    auto-merge behind the server gate; naming `ask` there would send the agent to "left for the user" for something land
    does without them. Every other label keeps the `ask --kind irreversible --command` line."""
    if policy.held_by_land(subject):
        return (f"Autonomous mode holds {hit[0]}, and the land skill denies a raw push, pull request, or merge in every mode, "
                "`--auto` included. In a repository that ran land's setup the run is in land mode: land the work with "
                f"`python3 {shlex.quote(policy.land_cli())} next`, which arms GitHub's auto-merge behind the repository's gate. "
                "Elsewhere the work stays committed on its branch, and the final report says where.")
    return (f"Autonomous mode holds irreversible actions. This looks like {hit[0]}. If it is needed, route it with --kind irreversible "
            f"and --command set to exactly the text below: a reviewer approves bounded ones, and the rest is left for the user and "
            f"listed in the final report.\n   {ask_usage(run.id)} --command {shlex.quote(subject)}")


def allowed_by_user(run, subject):
    """Whether the user allowed this exact command for the run, on the gateway grant page when the run started."""
    from . import grants

    return grants.allows(run, subject)


def leave_for_user(run, subject, why):
    run.record_decision({"kind": "irreversible", "question": f"run `{subject}`", "command": subject, "pick": "(not done)", "why": why,
                         "basis": "left for the user", "left": True})
    return "refuse", (f"Left for the user: {why}. Do not retry it or look for another way to the same effect. Carry on with everything "
                      "that does not depend on it; the final report lists it.")


def on_post_tool(event, run, role):
    notes = []
    if event.can_inject and not is_briefed(run, event.session):
        mark_briefed(run, event.session)
        notes.append(root_briefing(run, run.data().get("trigger")) if role == "root" else delegate_briefing(run))
    return ("context", "\n\n".join(notes)) if notes and event.can_inject else PASS


def on_stop(event, run, role):
    if event.waiting_on_background:
        return PASS
    if event.hold:
        moment = time.localtime(event.hold["until"])
        until = time.strftime("%H:%M" if time.strftime("%Y-%m-%d", moment) == time.strftime("%Y-%m-%d") else "%Y-%m-%d %H:%M", moment)
        return "note", f"autorun: run {run.id} paused on a timed hold until {until}: {event.hold.get('reason')}"
    if role != "root":
        if event.stop_hook_active or not policy.ends_with_question(event.last_message):
            return PASS
        return "block", (
            "You are in an autonomous run and ended on a question nobody will answer. "
            f"Decide it yourself or route it:\n   {ask_usage(run.id)}\nThen finish your task."
        )
    data = run.data()
    with run.update() as d:
        idle = d.get("activity", 0) == d.get("activity_at_last_block", -1)
        d["idle_blocks"] = d.get("idle_blocks", 0) + 1 if idle else 0
        d["activity_at_last_block"] = d.get("activity", 0)
        idle_blocks = d["idle_blocks"]
    if idle_blocks >= policy.config()["stop_idle_limit"]:
        with run.update() as d:
            d["blocked"] = f"it stopped {idle_blocks} times in a row without progress"
        run.set_status("blocked")
        notify(run, f"autorun run {run.id} ended as blocked")
        return "block", (f"Run {run.id} stopped {idle_blocks} times in a row without progress, so it has ended as blocked and autonomous "
                         f"mode is off. Reply to the user with its report, `{cli()} report --run {run.id}`, and say where it got stuck.")
    if not data.get("done"):
        return "block", (
            f"Autonomous mode is on (run {run.id}) and no done condition is set. Set one, then keep working:\n"
            f"   {cli()} start --run {run.id} --done \"<condition>\" [--check \"<command>\"]"
        )
    lead = "You ended on a question. Do not wait for the user; decide it or route it with the ask command below. " if policy.ends_with_question(event.last_message) else ""
    return "block", (
        f"{lead}Run {run.id} is not done. Done condition: {data['done']}. Keep working toward it.\n"
        f"Questions: {ask_usage(run.id)}\n"
        f"Finished: {cli()} done --run {run.id} --evidence \"<proof>\""
    )


def on_permission(event, run):
    """A permission prompt mid-run: allow what the user allowed or a reviewer judges routine, and leave the rest for the user
    instead of showing a prompt nobody is there to answer."""
    if policy.is_question_tool(event.tool):
        return PASS  # its prompt is the question itself; granting it would dismiss the dialog unanswered
    subject = policy.subject(event.tool, event.tool_input)
    if run.take_approval(subject) or policy.is_own_cli(event.tool, event.tool_input):
        return "allow", None
    hit = policy.irreversible(event.tool, event.tool_input)
    if hit:
        return ("allow", None) if allowed_by_user(run, subject) else leave_for_user(run, subject, f"it looks like {hit[0]}")
    if review_permission(event, run, subject):
        return "allow", None
    return leave_for_user(run, subject, "the reviewer would not allow it without the user")


def on_permission_denied(event, run):
    """An auto-mode classifier denial: if a reviewer judges the call routine, approve it once and let the agent retry."""
    if policy.irreversible(event.tool, event.tool_input):
        return PASS
    subject = policy.subject(event.tool, event.tool_input)
    if policy.is_own_cli(event.tool, event.tool_input):
        run.add_approval(subject)
        return "retry", None
    if review_permission(event, run, subject):
        run.add_approval(subject)
        return "retry", None
    return PASS


def review_permission(event, run, subject):
    from . import review

    verdict = review.review_permission(run, event.tool, event.tool_input)
    allowed = bool(verdict) and verdict["verdict"] == "allow"
    if allowed:
        run.record_decision({"question": f"permission: {subject}", "pick": "allow", "kind": "permission",
                             "basis": f"reviewer {verdict['model']}: {verdict.get('reason')}"})
    return allowed
