"""Land's hook decisions. Each handler returns (action, message); the hook-runtime skill renders it per agent.

Cost per event, which is the whole budget of this file (a hook has 30 seconds, and every rule set runs on every event):
- prompt: regexes over the prompt, at most one marker write.
- pre_tool: one shell parse for a line naming git, gh, curl, or land.py; at most three local git calls (5 s each) and
  only for a commit-like command. Never the network.
- stop: one marker read, and one sentinel record read when a PR is in flight.

The rules read `Mode` and local git only. What GitHub thinks (merged, parked, held) reaches them through the fields the
CLI wrote into the marker.
"""
from __future__ import annotations

import os
import shlex
import time
from typing import Optional

from . import commands, mode, model, paths, siblings, triggers

PASS = ("pass", None)
IDLE_LIMIT = 3
TRIGGER_WORDS = "commit, push, 開 PR, 發 PR, merge, ship, or /land"
LAND = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "land.py")
K = commands.WriteKind

OUTSIDE = ("Land mode is off, so this session does not {what}. Leave the work where it is: uncommitted in the main checkout, or "
           "committed on its own branch or worktree. The user starts a landing by saying " + TRIGGER_WORDS + ". Do not ask them "
           "to; finish the task and say where the work is.")
ON_DEFAULT = ("This would commit on {branch}, the default branch. In land mode the work lands from a branch: run `{cli} next`, "
              "which moves uncommitted work to a new branch first and tells you to commit there.")
THROUGH_CLI = ("In land mode every GitHub write goes through land's CLI, which pushes and opens the pull request as the bot and "
               "never merges by hand: run `{cli} next` instead of `{shown}`.")
LEAD_ONLY = "Only the session that owns the landing runs `next`. Commit your fix on the branch and hand back; the lead lands it."
PUSH_NOT_SAID = ("The user's words did not ask for a push ({by}), so `next --push` is not yours to pass. Run `{cli} next` without it; "
                 "it fast-forwards the default branch locally and prints the push for the user.")
RUNNER_IS_THE_USERS = ("The local runner starts agents on its own whenever a pull request needs one, so installing, running, "
                       "stopping, or removing it is the user's act, never an autonomous run's. `runner status` only reads it.")
PREVIEW_IS_THE_USERS = ("`preview enable` and `update` with --apply open a pull request with the user's login that merges with no "
                        "review, and `preview keys` writes a secret, so only the user runs them. Print the state with "
                        "`{cli} preview` and put the exact command in your final report.")
SETUP_IS_THE_USERS = ("`setup --apply` changes this repository's merge gate, which only the user does. Print the plan with "
                      "`{cli} setup` and put the exact command in your final report.")
STATE_IS_LANDS = "Land's state under {home} is written by its hook and CLI only."
MERGE_NEVER = ("Nothing merges a pull request by hand, with or without --auto. `{cli} next` arms GitHub's auto-merge once the "
               "repository's gate is verified, and GitHub merges when the gate is green.")
NEVER_APPROVE = ("No agent approves a pull request, in any mode: the user's own review on GitHub is what releases one held for "
                 "them. Tell the user it waits for their review.")
GATE_IS_THE_USERS = ("A repository's rulesets and branch protections are its merge gate, which only the user changes, with "
                     "`{cli} setup` in their own terminal.")
LABELS_ARE_THE_GATES = ("`land:no-review` and `land:no-preview` come only from the user's own words, and `next` adds them to the "
                        "one pull request they waived; `land:parked` and `do not merge` are released by the user. No agent changes these labels.")
NOT_THIS_SESSION = "`next` lands this session's work only: drop `--session {named}`, or pass `--session {own}`."
NAME_THE_SESSION = ("This agent's commands carry no session the CLI can read, so `next` would not find this landing: run it as "
                    "`{cmd} next` with the same arguments.")


def cli(agent: Optional[str] = None, session: Optional[str] = None) -> str:
    """`python3 <this skill>/scripts/land.py`, shell-quoted, for messages. An agent whose tool processes carry no session
    variable the CLI can read (Cursor, Copilot) is told to pass `--session`, so `next` finds the marker its hook wrote."""
    base = f"python3 {shlex.quote(LAND)}"
    return f"{base} --session {agent}:{session}" if agent and session and agent not in mode.SESSION_ENV else base


def own_session(event) -> str:
    return f"{event.agent}:{event.session}"


def now() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%S%z")


def briefing(m: model.Mode, cmd: Optional[str] = None) -> str:
    """What the agent is told when land mode starts; `cmd` is the CLI as this agent must call it."""
    c = cmd or cli()
    by = m.entry.by if m.entry else "/land"
    take_over = f" `{c} next {m.entry.pr_hint}`" if m.entry and m.entry.pr_hint else ""
    lines = [
        f"Land mode is on: the user said \"{by}\". Load the `land` skill and land the finished work with `{c} next --title "
        f"\"<title>\" --body-file <file>`{', or take over their pull request with' + take_over if take_over else ''}. Do the one "
        "thing it prints and run it again until it prints a wait or an outcome.",
        "Raw `git push`, `gh pr create`, and `gh pr merge` are denied; `next` pushes and opens the pull request as the bot, and "
        "GitHub merges it behind the repository's gate. In a repository without that gate, `next` pushes and opens it as the "
        "user and never merges it: a person does.",
        "Until a pull request is open you may still ask the user a question. Once one is open, the turn ends only when it is "
        "merged, parked, or closed, held for the user's review, or watched by the sentinel line `next` prints.",
    ]
    if m.bypass:
        target = m.bypass.pr.url if m.bypass.pr else "the next pull request this session opens"
        what = "their review" if m.bypass.waives == "review" else "the preview, keeping their review,"
        lines.append(f"The user waived {what} for {target} (\"{m.bypass.phrase}\"): `next` writes a no-preview request and adds "
                     f"the `{model.WAIVER_LABELS[m.bypass.waives]}` label to that one pull request, whatever preview flags you pass. "
                     "It never covers `.github/land.json` or a workflow.")
    return "\n".join(lines)


def run_briefing(cmd: str) -> str:
    """What an autonomous run in a repository that ran setup is told when it starts: it is in land mode."""
    return (f"This autonomous run is in land mode, because this repository ran land's setup: load the `land` skill and land the "
            f"finished work with `{cmd} next --title \"<title>\" --body-file <file>`, then follow what it prints until it merges, "
            "parks, or is held for the user's review. Make that part of the run's done condition, with "
            f"`{cmd} status --held-ok --landed-since {int(time.time())}` as its check. Raw `git push`, `gh pr create`, and `gh pr merge` are denied.")


def is_delegate(event) -> bool:
    return bool(os.environ.get("AUTORUN_DELEGATE")) or siblings.autonomous(event.agent, event.session)[1] == "delegate"


def handle(event) -> tuple[str, Optional[str]]:
    if not event.session:
        return PASS
    if event.kind == "prompt":
        return on_prompt(event)
    if event.kind == "pre_tool":
        return on_pre_tool(event)
    if event.kind == "post_tool":
        return on_post_tool(event)
    if event.kind == "stop" and not event.agent_id:
        return on_stop(event)
    return PASS


def on_prompt(event) -> tuple[str, Optional[str]]:
    """Read the user's words; this is the only place land mode starts, ends by request, or gains a bypass. A prompt that
    asks for none of these creates no marker."""
    found = triggers.intent(event.prompt)
    if is_delegate(event):
        return PASS
    if mode.load(event.agent, event.session).origin == mode.RUNNER:
        return PASS
    if found == triggers.NONE:
        gated = commands.tree_mode(commands.work_tree_root(event.cwd)) == "gated"
        if gated and event.can_inject and triggers.starts_a_run(event.prompt):
            return "context", run_briefing(cli(event.agent, event.session))
        return PASS
    agent, session = event.agent, event.session
    if found.kind == "exit":
        m = mode.leave(agent, session)
        where = f"{m.pr.url} stays open on GitHub; `/land {m.pr.number}` resumes it." if m.pr else "Nothing lands until the user asks again."
        return "context", f"Land mode is off for this session. {where}"
    if found.kind == "enter":
        m = mode.enter(agent, session, model.Entry(found.trigger, now(), found.pr))
        if found.bypass:
            m = mode.record_bypass(agent, session, model.Bypass(found.bypass, now(), waives=found.waives))
        if not event.can_inject:
            return PASS
        mode.mark_briefed(agent, session)
        return "context", briefing(m, cli(agent, session))
    m = mode.record_bypass(agent, session, model.Bypass(found.bypass, now(), waives=found.waives))
    target = (f"for {m.bypass.pr.url}. `next` applies it there, and it ends with that pull request" if m.bypass and m.bypass.pr
              else "for the next pull request this session opens")
    what = "review waiver (no review, no preview)" if m.bypass and m.bypass.waives == "review" else "preview waiver (no preview; their review stays)"
    return "context", f"The user's {what} is recorded {target}. It never covers `.github/land.json` or a workflow."


def deny_reason(write: commands.Write, active: bool, checkout: Optional[commands.Checkout], autonomous: bool, subagent: bool,
                may_push: bool = False, by: Optional[str] = None, session: Optional[str] = None, cmd: Optional[str] = None) -> Optional[str]:
    """Why this write is denied, or None. Pure: the whole local rule, one row per kind.

    | kind          | outside land mode                       | in land mode                                   |
    |---------------|-----------------------------------------|------------------------------------------------|
    | STATE         | deny STATE_IS_LANDS                     | same                                           |
    | APPROVE       | deny NEVER_APPROVE                      | same                                           |
    | GATE          | deny GATE_IS_THE_USERS                  | same                                           |
    | GATE_LABEL    | deny LABELS_ARE_THE_GATES               | same                                           |
    | LAND_SETUP    | deny SETUP_IS_THE_USERS if autonomous   | same                                           |
    | LAND_PREVIEW  | deny PREVIEW_IS_THE_USERS if autonomous | same                                           |
    | LAND_RUNNER   | deny RUNNER_IS_THE_USERS if autonomous  | same                                           |
    | COMMIT        | deny OUTSIDE if checkout.on_default     | deny ON_DEFAULT if checkout.on_default, except |
    |               |                                         | in a local-merge repo                          |
    | FAST_FORWARD  | as COMMIT, but pass in a local-merge    | same                                           |
    |               | repo (the skills repo's rule)           |                                                |
    | PUSH          | deny OUTSIDE                            | deny THROUGH_CLI                               |
    | PR_CREATE     | deny OUTSIDE                            | deny THROUGH_CLI                               |
    | PR_MERGE      | deny OUTSIDE + MERGE_NEVER              | deny MERGE_NEVER                               |
    | PR_WRITE      | pass                                    | deny THROUGH_CLI                               |
    | LAND_NEXT     | deny OUTSIDE                            | pass; deny LEAD_ONLY for a subagent, and       |
    |               |                                         | PUSH_NOT_SAID for --push the user never said,  |
    |               |                                         | NOT_THIS_SESSION for another `--session`       |

    A COMMIT or FAST_FORWARD whose checkout is unknown, detached, or has no default branch passes: a false deny stops
    every commit of every agent, and the ruleset still refuses the push.
    """
    kind, c = write.kind, cmd or cli()
    if kind is K.STATE:
        return STATE_IS_LANDS.format(home=paths.home())
    if kind is K.APPROVE:
        return NEVER_APPROVE
    if kind is K.GATE:
        return GATE_IS_THE_USERS.format(cli=c)
    if kind is K.GATE_LABEL:
        return LABELS_ARE_THE_GATES
    if kind is K.LAND_SETUP:
        return SETUP_IS_THE_USERS.format(cli=c) if autonomous else None
    if kind is K.LAND_PREVIEW:
        return PREVIEW_IS_THE_USERS.format(cli=c) if autonomous else None
    if kind is K.LAND_RUNNER:
        return RUNNER_IS_THE_USERS if autonomous else None
    if kind in (K.COMMIT, K.FAST_FORWARD):
        if checkout is None or not checkout.on_default or checkout.mode == "local-merge" and (active or kind is K.FAST_FORWARD):
            return None
        if active:
            return ON_DEFAULT.format(branch=checkout.branch, cli=c)
        return OUTSIDE.format(what=f"commit on {checkout.branch}, the default branch")
    if kind in (K.PUSH, K.PR_CREATE):
        if active:
            return THROUGH_CLI.format(cli=c, shown=write.shown)
        return OUTSIDE.format(what="push" if kind is K.PUSH else "open a pull request")
    if kind is K.PR_MERGE:
        return MERGE_NEVER.format(cli=c) if active else OUTSIDE.format(what="merge") + " " + MERGE_NEVER.format(cli=c)
    if kind is K.PR_WRITE:
        return THROUGH_CLI.format(cli=c, shown=write.shown) if active else None
    if kind is K.LAND_NEXT:
        if not active:
            return OUTSIDE.format(what="land work")
        if subagent:
            return LEAD_ONLY
        if write.session and session and write.session != session:
            return NOT_THIS_SESSION.format(named=write.session, own=session)
        if not write.session and session and session.split(":", 1)[0] not in mode.SESSION_ENV:
            return NAME_THE_SESSION.format(cmd=c)
        if write.push and not may_push:
            return PUSH_NOT_SAID.format(by=f"they said \"{by}\"" if by else "this landing was not started by their words", cli=c)
    return None


def on_pre_tool(event) -> tuple[str, Optional[str]]:
    """Deny the first write the table refuses, and count the call as progress while a landing is in flight."""
    agent, session = event.agent, event.session
    cwd = commands.cwd_of(event.tool_input, event.cwd)
    found = commands.call_writes(event.tool, event.tool_input, event.cwd, paths.home())
    m = mode.load(agent, session)
    if mode.in_flight(m):
        mode.note_activity(agent, session)
    if not found:
        return PASS
    checkouts: dict[Optional[str], Optional[commands.Checkout]] = {}
    for w in found:
        if w.kind in (K.COMMIT, K.FAST_FORWARD) and w.workdir not in checkouts:
            checkouts[w.workdir] = commands.checkout(w.workdir)
    run, role = siblings.autonomous(agent, session)
    first = next(iter(checkouts.values()), None)
    root = first.root if first else commands.work_tree_root(cwd)
    gated = (first.mode if first else commands.tree_mode(root)) == "gated"
    active = mode.active(m, bool(run) and gated)
    subagent = bool(event.agent_id) or role in ("subagent", "delegate")
    for w in found:
        reason = deny_reason(w, active, checkouts.get(w.workdir), bool(run), subagent, mode.may_push(m),
                             m.entry.by if m.entry else None, own_session(event), cli(agent, session))
        if reason:
            return "deny", reason
    return PASS


def on_post_tool(event) -> tuple[str, Optional[str]]:
    """Brief an agent that could not be briefed at prompt time (Cursor), once."""
    m = mode.load(event.agent, event.session)
    if not (event.can_inject and mode.in_flight(m) and m.entry) or mode.briefed(event.agent, event.session):
        return PASS
    mode.mark_briefed(event.agent, event.session)
    return "context", briefing(m, cli(event.agent, event.session))


def on_stop(event) -> tuple[str, Optional[str]]:
    """Hold the lead's turn while a pull request is in flight and nothing watches it. Before a pull request exists the
    rule asks nothing, so a playbook may end its turn on a question to the user."""
    agent, session = event.agent, event.session
    m = mode.load(agent, session)
    if not (mode.in_flight(m) and m.pr) or event.waiting_on_background or event.hold or m.cls is model.PRClass.HELD:
        return PASS
    if siblings.sentinel_alive(agent, session, m.pr):
        return PASS
    if mode.note_block(agent, session) >= IDLE_LIMIT:
        return "note", (f"land: {m.pr.url} is still in flight and nothing watches it; the turn ends after {IDLE_LIMIT} stops with "
                        f"nothing done between them. It stays open on GitHub, and `/land {m.pr.number}` resumes it.")
    cls = m.cls.value if m.cls else "open"
    if m.cls in model.WAITS:
        return "block", (f"Land mode is on and {m.pr.url} is {cls} with nothing watching it. Run `{cli(agent, session)} next` and start the "
                         "sentinel line it prints as a background job, then end the turn.")
    return "block", f"Land mode is on and {m.pr.url} is {cls}. Run `{cli(agent, session)} next` and do what it prints."
