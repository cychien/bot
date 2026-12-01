#!/usr/bin/env python3
"""Autonomous mode: keep an agent working until done, routing its questions instead of blocking on the user.

usage:
  autorun.py start [--run ID] --done TEXT [--check CMD] [--goal TEXT] [--cwd DIR] [--backlog PATH]
                   [--spend USD --spend-basis TEXT] [--allow COMMAND ...]
  autorun.py ask [--run ID] --kind KIND --question TEXT [--option TEXT ...] --pick TEXT --why TEXT --confidence LEVEL [--command TEXT] [--backlog PATH]
  autorun.py done [--run ID] --evidence TEXT
  autorun.py stop [--run ID] [--blocked TEXT]
  autorun.py status | report [--run ID]

Nothing here waits for the user: a question is decided, deferred for the final report, or left for the user to act on.
"""
import argparse
import os
import pathlib
import runpy
import shlex
import subprocess
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from autorun_lib import store  # noqa: E402


def legacy_hook():
    """Hooks registered before the hook-runtime skill call `autorun.py hook`; hand them to the runtime beside this skill."""
    for scripts in (os.path.dirname(os.path.abspath(__file__)), os.path.dirname(os.path.realpath(__file__))):
        runtime = os.path.join(scripts, "..", "..", "hook-runtime", "scripts", "hook_runtime.py")
        if os.path.isfile(runtime):
            runpy.run_path(os.path.abspath(runtime), run_name="__main__")
            return


def cli_session(ref):
    """(agent, session) from --session AGENT:ID, else the agent CLI this command runs under."""
    if ref:
        agent, _, session = ref.partition(":")
        return agent, session
    agent, session, _ = store.host_agent(store.processes())
    return agent, session


def cmd_mode(args):
    agent, session = cli_session(args.session)
    store.clear_undecided(agent, session)
    print(f"Working interactively: {args.reason}. Ask the user when you genuinely need them.")


def cmd_start(args):
    table = store.processes()
    host, host_session, proc = store.host_agent(table)
    agent, session = cli_session(args.session) if args.session else (host, host_session)
    store.clear_undecided(agent, session)
    bound, role = store.lookup(agent, session)
    run = store.resolve_cli(args.run) if args.run else (bound or store.resolve_cli(None))
    if run:
        refuse_delegate(run, (agent, session, proc), "sets the done condition")
    if (args.spend is None) != (args.spend_basis is None) or (args.spend is not None and args.spend <= 0):
        sys.exit("autorun: pass --spend <dollars above 0> and --spend-basis \"<which paid calls it counts>\" together, or neither")
    allow = [c.strip() for c in args.allow or [] if c.strip()]
    from autorun_lib import policy

    for command in [c for c in allow if policy.held_by_land(c)]:
        allow.remove(command)
        print(f"Not allowed for the run: `{command}`. The land skill's hooks deny a raw push, pull request, or merge in every mode, "
              "so no grant lets it through; the run lands its work with land's `land.py next` instead.")
    cwd = os.path.realpath(args.cwd or os.getcwd())
    if not os.path.isdir(cwd):
        sys.exit(f"autorun: --cwd {args.cwd}: no such directory")
    if not run:
        run = store.create_run(agent, session, cwd, "start command", args.goal, proc)
        if not session:
            store.add_pending(run, (proc and store.proc_cwd(proc["pid"])) or cwd)
    refuse_narrowing(run, args)
    with run.update() as d:
        if d.get("done") and (d["done"], d.get("check")) != (args.done, args.check):
            d.setdefault("done_history", []).append({"at": store.now(), "done": d["done"], "check": d.get("check")})
        d["done"], d["check"] = args.done, args.check
        if d.get("cwd") != cwd:
            d["cwd"] = cwd
            if not store.has_commit(cwd, d.get("base")):
                d["base"] = store.git_head(cwd)
        if args.goal:
            d["prompt"] = args.goal
        if args.backlog:
            d["backlog"] = os.path.realpath(os.path.expanduser(args.backlog))
    print(f"Run {run.id} is active. Done condition: {args.done}" + (f" (verified by: {args.check})" if args.check else ""))
    from autorun_lib import grants

    spend = (args.spend, args.spend_basis) if args.spend is not None else None
    spending = grants.request(run, agent, session, args.goal or args.done, spend, allow)
    if spending:
        print(spending)
    print(f"Working directory: {cwd}")
    print(f"Decisions log: {run.decisions_path}")


def segments(check):
    return {part.strip() for part in (check or "").split("&&") if part.strip()}


def extends(old, new):
    """Whether the replacement keeps everything the current done condition demands and only adds to it."""
    def squash(text):
        return " ".join((text or "").lower().split())
    return squash(old["done"]) in squash(new["done"]) and segments(old.get("check")) <= segments(new.get("check"))


def refuse_narrowing(run, args):
    """Only the user may relax what done means, and an autonomous run never waits for them, so it never narrows."""
    data = run.data()
    current = {"done": data.get("done"), "check": data.get("check")}
    if not current["done"] or extends(current, {"done": args.done, "check": args.check}):
        return
    sys.exit(f"""autorun: the new done condition narrows run {run.id}: it drops or rewrites part of the current one ("{current['done']}"{f", checked by `{current['check']}`" if current['check'] else ""}). Shipping less than was asked is the user's call, so a run never narrows it.
To only add conditions, keep the current text and the current check and append to them. If the current condition cannot be met, end the run as blocked: {cli_path()} stop --run {run.id} --blocked "<what cannot be met and why>".""")


def cli_path():
    return f"python3 {os.path.abspath(sys.argv[0])}"


def cmd_ask(args):
    from autorun_lib import policy, review

    run = _active_run(args.run)
    if args.kind == "dead-end" and policy.about_usage_limit(args.question, args.pick, args.why):
        sys.exit(NOT_A_GATE)
    question = {"kind": args.kind, "question": args.question, "options": args.option or [], "pick": args.pick,
                "why": args.why, "confidence": args.confidence, "command": args.command}
    if args.kind in ("detail", "choice") and args.confidence == "high":
        run.record_decision({**question, "basis": f"high-confidence {args.kind}"})
        print(f"DECIDED: proceed with: {args.pick}\n{LOGGED.format(path=run.decisions_path)}")
        return
    if args.kind in ("detail", "choice", "direction"):
        verdict = review.review_question(run, question)
        if verdict and verdict["verdict"] == "decide":
            pick = verdict.get("pick") or args.pick
            run.record_decision({**question, "pick": pick, "basis": f"reviewer {verdict['model']}: {verdict.get('reason')}"})
            print(f"DECIDED by independent review ({verdict['model']}): proceed with: {pick}\n"
                  f"Reviewer: {verdict.get('reason')}\n{LOGGED.format(path=run.decisions_path)}")
            return
        if verdict:
            question.update(pick=verdict.get("pick") or args.pick, review={"model": verdict["model"], "reason": verdict.get("reason")})
        defer(run, question, args.backlog or run.data().get("backlog"))
        return
    if args.kind == "irreversible":
        if policy.held_by_land(args.command):
            print("The land skill's hooks deny a raw push, pull request, or merge in every mode, so no review can let it through; "
                  f"the run lands its work with `python3 {shlex.quote(policy.land_cli())} next`.")
        elif policy.config().get("review_irreversible") and not policy.user_only(args.command):
            verdict = review.review_irreversible(run, question)
            if verdict and verdict["verdict"] == "approve" and str(verdict.get("class")) in BOUNDED_CLASSES:
                run.record_decision({**question, "basis": f"reviewer {verdict['model']} approved, class {verdict.get('class')}: {verdict.get('reason')}"})
                if args.command:
                    run.add_approval(args.command)
                then = "run the exact --command now; it goes through once." if args.command else "proceed with it."
                print(f"APPROVED by independent review ({verdict['model']}): {then}\n"
                      f"Reviewer: {verdict.get('reason')}\n{LOGGED.format(path=run.decisions_path)}")
                return
            if verdict:
                question["review"] = {"model": verdict["model"], "reason": verdict.get("reason")}
        leave(run, question)
        return
    run.record_decision({**question, "basis": "dead end"})
    print(f"""DEAD END recorded in {run.decisions_path}.
- Main agent: if no other approach is left, end the run as blocked and reply with the report it prints, which says where it stopped: {cli_path()} stop --run {run.id} --blocked "<what blocks it>"
- Subagent or delegate: end your task now, saying what is done and what blocks it; the main agent decides what comes next.""")


def defer(run, question, backlog):
    """Proceed with the best answer and keep the question for the user to revisit when the run is over."""
    review = question.get("review")
    if backlog:
        path = pathlib.Path(backlog).expanduser().resolve()
        path.parent.mkdir(parents=True, exist_ok=True)
        text = path.read_text() if path.exists() else "# Backlog\n"
        if DEFERRED_SECTION not in text:
            text = text.rstrip("\n") + f"\n\n{DEFERRED_SECTION}\n"
        fields = [f"- Source: autonomous run {run.id}, {store.now()[:10]}",
                  *([f"- Options: {'; '.join(question['options'])}"] if question.get("options") else []),
                  f"- Taken: {question['pick']}",
                  f"- Why: {question['why']}",
                  *([f"- Reviewer: {review['model']}: {review.get('reason')}"] if review else []),
                  "- Revisit: confirm what was taken, or say what to change; the run did not wait for an answer."]
        path.write_text(text.rstrip("\n") + f"\n\n### {question['question']}\n\n" + "\n".join(fields) + "\n")
    run.record_decision({**question, "basis": "deferred for the user to revisit" + (f", in the backlog at {backlog}" if backlog else ""),
                         "revisit": True})
    print(f"DEFERRED: proceed with: {question['pick']}\nNobody could settle it for the user, so the run takes this answer and "
          "the final report lists it for them to revisit. " + LOGGED.format(path=run.decisions_path))


def leave(run, question):
    """An irreversible action nobody but the user may approve: the run does not do it and reports it instead."""
    run.record_decision({**question, "basis": "left for the user", "left": True})
    print(f"LEFT FOR THE USER: do not do it, and do not look for another way to the same effect. Carry on with everything that "
          f"does not depend on it; the final report lists it for the user. {LOGGED.format(path=run.decisions_path)}")


DEFERRED_SECTION = "## Deferred by autonomous runs"
DONE_REJECTIONS = 2  # the done review may send a run back this often; after that its objection goes to the report
LAST_WORD = ("Before you reply, cancel every wakeup or schedule you set and stop every background wait or sentinel you started, "
             "because the user reads only your last message: if anything wakes you after the report anyway, reply with the "
             "report again, never a status line.")
BOUNDED_CLASSES = {"1", "2", "3", "4"}


LOGGED = "Recorded in {path}. List it in your final report; do not stop for it."
NOT_A_GATE = ("NOT A DEAD END: a usage limit resets on its own, so it is neither a dead end nor a question for the user. "
              "Do not ask. Finish the piece in hand and end your turn with a status line, not a question: "
              "Claude Code waits and continues the task after the reset, while a pending question holds the session until the user answers. "
              "After the reset, resume a subagent that stopped on the limit with SendMessage. Salvo runs wait for the reset and resume on their own.")


def cmd_done(args):
    from autorun_lib import review

    run = _active_run(args.run)
    refuse_delegate(run, None, "declares the run done")
    data = run.data()
    if not data.get("done"):
        sys.exit("NOT DONE: no done condition is set. Set one with start first.")
    if data.get("check"):
        result = subprocess.run(data["check"], shell=True, cwd=data.get("cwd") or None, capture_output=True, text=True)
        if result.returncode != 0:
            tail = (result.stdout + result.stderr)[-3000:]
            sys.exit(f"NOT DONE: the check `{data['check']}` exited {result.returncode}. Keep working.\n{tail}")
    verdict = review.review_done(run, args.evidence)
    if verdict:
        if verdict["verdict"] == "not_done":
            with run.update() as d:
                d["done_rejections"] = rejections = d.get("done_rejections", 0) + 1
            if rejections <= DONE_REJECTIONS:
                sys.exit(f"NOT DONE according to independent review ({verdict['model']}): {verdict.get('reason')}\n"
                         "Keep working. If you disagree, fix the gap the reviewer names or explain it in --evidence.")
            run.record_decision({"kind": "done review", "question": f"the done review still objects: {verdict.get('reason')}",
                                 "pick": "finished anyway", "why": f"rejected {rejections} times; a run never loops on review",
                                 "basis": f"done review {verdict['model']}", "revisit": True})
        elif verdict.get("revisit"):
            run.record_decision({"kind": "done review", "question": verdict["revisit"], "pick": "left as built",
                                 "why": verdict.get("reason"), "basis": f"done review {verdict['model']}", "revisit": True})
        if verdict["verdict"] == "needs_user":
            run.record_decision({"kind": "gap", "question": verdict.get("question") or verdict.get("reason"), "pick": "(left open)",
                                 "why": verdict.get("reason"), "basis": f"done review {verdict['model']}: only the user can fill it",
                                 "left": True})
    with run.update() as d:
        d["evidence"] = args.evidence
    ended = run.set_status("done")
    print(f"Run {run.id} is done. Autonomous mode is off" + (f"; {ended}" if ended else "") + f". {LAST_WORD}\n")
    print(report(run))


def cmd_status(args):
    run = store.resolve_cli(args.run)
    if not run:
        print("No autonomous run for this session.")
        return
    print(report(run))


def cmd_stop(args):
    run = _active_run(args.run)
    refuse_delegate(run, None, "stops the run")
    if args.blocked:
        with run.update() as d:
            d["blocked"] = args.blocked
    ended = run.set_status("blocked" if args.blocked else "stopped")
    print(f"Run {run.id} {'ended as blocked' if args.blocked else 'stopped'}. Autonomous mode is off" + (f"; {ended}" if ended else "") + ".")
    if args.blocked:
        print(f"Reply to the user with this report. {LAST_WORD}\n")
        print(report(run))


def report(run):
    data = run.data()
    lines = [f"# Autonomous run {run.id} ({data.get('status')})", "",
             f"- Done condition: {data.get('done') or '(not set)'}" + (f", checked by `{data['check']}`" if data.get("check") else "")]
    for old in data.get("done_history", []):
        lines.append(f"- Replaced at {old['at']}: {old['done']}" + (f", checked by `{old['check']}`" if old.get("check") else ""))
    if data.get("evidence"):
        lines.append(f"- Evidence: {data['evidence']}")
    if data.get("blocked"):
        lines.append(f"- Blocked: {data['blocked']}")
    decisions = run.decisions()
    left = [d for d in decisions if d.get("left")]
    revisit = [d for d in decisions if d.get("revisit")]
    settled = [d for d in decisions if not d.get("left") and not d.get("revisit")]
    lines += ["", f"## Left for you ({len(left)})", ""]
    lines += [f"- {d.get('question')}" + (f": `{d['command']}`" if d.get("command") else "") + f" ({d.get('why')})" for d in left] or ["- none"]
    lines += ["", f"## Decided without you, to revisit ({len(revisit)})", ""]
    lines += [f"- {d.get('question')} -> {d.get('pick')} ({d.get('basis')})" for d in revisit] or ["- none"]
    lines += ["", f"## Decided without you ({len(settled)})", ""]
    lines += [f"- {d.get('question')} -> {d.get('pick')} ({d.get('basis')})" for d in settled] or ["- none"]
    lines += ["", f"Files: {run.dir}"]
    return "\n".join(lines)


def refuse_delegate(run, caller, action):
    """Only the run's root session may change its done condition or finish it."""
    if caller is None:
        caller = store.host_agent(store.processes())
    agent, session, proc = caller
    bound, role = store.lookup(agent, session)
    if bound and bound.id == run.id:
        if role == "root":
            return
        who = f"works inside run {run.id} as a {role}"
    elif os.environ.get("AUTORUN_RUN"):
        who = f"was started by run {os.environ['AUTORUN_RUN']}"
    elif proc and not store.is_registered(run, proc):
        who = f"is an agent process of its own that run {run.id} never registered as its root"
    else:
        return
    sys.exit(f"autorun: this session {who}, and only its root {action}. "
             "Finish your task and state in your final message what done means for it.")


def _active_run(run_id):
    run = store.resolve_cli(run_id)
    if not run or not run.active:
        sys.exit("autorun: no active run. Pass --run <id> from the hook message.")
    return run


def main():
    if len(sys.argv) >= 2 and sys.argv[1] == "hook":
        legacy_hook()
        return
    parser = argparse.ArgumentParser(description="Autonomous mode for coding agents")
    sub = parser.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("start")
    p.add_argument("--run")
    p.add_argument("--session")
    p.add_argument("--done", required=True)
    p.add_argument("--check")
    p.add_argument("--goal")
    p.add_argument("--cwd")
    p.add_argument("--backlog", metavar="PATH")
    p.add_argument("--spend", type=float, metavar="USD")
    p.add_argument("--spend-basis", metavar="TEXT")
    p.add_argument("--allow", action="append", metavar="COMMAND", help="an exact user-only command the run will need, such as its deploy")
    p = sub.add_parser("mode")
    p.add_argument("mode", choices=["interactive"])
    p.add_argument("--reason", required=True)
    p.add_argument("--session")
    p = sub.add_parser("ask")
    p.add_argument("--run")
    p.add_argument("--kind", required=True, choices=["detail", "choice", "direction", "irreversible", "dead-end"])
    p.add_argument("--question", required=True)
    p.add_argument("--option", action="append")
    p.add_argument("--pick", required=True)
    p.add_argument("--why", required=True)
    p.add_argument("--confidence", required=True, choices=["high", "medium", "low"])
    p.add_argument("--command")
    p.add_argument("--backlog", metavar="PATH")
    p = sub.add_parser("done")
    p.add_argument("--run")
    p.add_argument("--evidence", required=True)
    for name in ("status", "report"):
        sub.add_parser(name).add_argument("--run")
    p = sub.add_parser("stop")
    p.add_argument("--run")
    p.add_argument("--blocked", metavar="TEXT", help="end the run because this blocks it, with the report")
    args = parser.parse_args()
    {"start": cmd_start, "mode": cmd_mode, "ask": cmd_ask, "done": cmd_done, "status": cmd_status, "report": cmd_status,
     "stop": cmd_stop}[args.cmd](args)


if __name__ == "__main__":
    main()
