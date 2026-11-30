---
name: sentinel
description: Wait in the background without spending tokens and wake the agent exactly when it has to act - when a local background job goes silent (a hung build, verify run, or dev server), when a command's result changes (CI finishing on a pull request, a new review comment, a deploy's status), or when a command reaches a wanted exit code (a URL that comes up, a file that appears). Time only ever asks, it never stops a job. Use whenever you would otherwise poll in a loop, sleep and check, or end a turn on background work that might hang, even if the user only says "watch the CI", "tell me when it's done", or "幫我盯著".
---

# Sentinel

An agent that waits on something either burns tokens polling or ends its turn and hopes a notification comes. A sentinel is a background job that sleeps between cheap checks and exits only when there is something to act on: its exit is the notification, because the harness tells the agent when a background job ends. Never write a `while ...; sleep` loop to wait; start a sentinel instead.

Run every sentinel as a background job of your own (Claude Code: Bash with `run_in_background`), so its exit reaches you. When it reports, act on the report, then start it again if there is more to wait for; its last lines give the exact command. Each one exits on its own when your agent process exits, so none outlives the session.

```
python3 scripts/sentinel.py silence                                   # ask about background jobs that went silent
python3 scripts/sentinel.py change [options] -- <command ...>         # wake when the command's result changes
python3 scripts/sentinel.py until [--exit <code> ...] [options] -- <command ...>   # wake on one of these exit codes (default 0)
python3 scripts/sentinel.py list                                      # the sentinels running for this session
python3 scripts/sentinel.py stop [<label> | --all]                    # stop one (default: silence)
python3 scripts/sentinel.py ack <pid>                                 # silence never asks about this idle process again
```

Every command takes `--session <agent:id>`; without it a sentinel belongs to the session the agent's environment names (`CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID`, `GEMINI_SESSION_ID`), else to the agent process.

## Waiting on a command: change and until

`change` runs the command every `--every` (default 30s) and wakes you when its exit code or output differs from where it started. `until` wakes you when the command exits with one of the `--exit` codes, at once if it already does. Both report the command, how long they waited, and the output before and now.

- `--confirm <n>` (default 2): a result counts only once it holds for n checks in a row, and `change` takes its starting point the same way, so one flaky call, such as a network error, wakes nobody.
- `--ask-after <duration>` (default 1h; 0 never asks): past it the sentinel wakes you to ask whether the wait is still worth it, with the last result. It never decides that on its own.
- `--label <name>`: one sentinel per label runs per session; by default the label comes from the command, so the same wait is never started twice.
- A check that takes longer than 120 seconds is ended and counts as a result of its own. A command that cannot run at all is named at once (exit 1).

Durations are seconds or a number with `s`, `m`, or `h`. Shape the command so its output changes only when you care: pipe through `jq` or `--json` fields rather than printing timestamps, and wrap a pipeline in `sh -c '...'`.

Recipes:

```
# CI on a pull request: gh exits 8 while checks are pending, 0 when all pass, 1 when any fails
python3 scripts/sentinel.py until --exit 0 --exit 1 -- gh pr checks 123
# a new review or comment on a pull request
python3 scripts/sentinel.py change --every 2m -- gh pr view 123 --json reviews,comments --jq '[.reviews[].id, .comments[].id] | length'
# a deploy or preview URL coming up
python3 scripts/sentinel.py until --every 15s -- curl -sf -o /dev/null https://preview.example.com/health
# a file another process writes when it is done
python3 scripts/sentinel.py until --every 10s -- test -f build/done.marker
```

## Watching local jobs: silence

Time asks the lead a question; it never stops a job. Only a certain signal stops or blocks something: an event (a delegate handed back but its work still runs), a construct that cannot end (a self-matching `pgrep -f`, a poll loop on a verify run), or the lead's own decision. The `guard` skill holds the lead's turn while background work runs and no silence sentinel watches it.

The silence sentinel finds the agent process that started it (the first ancestor of its parent shell that is not a shell) and watches every other shell under it, each with the processes below it, as one job. It never looks at another agent's processes, and it exits with an error when it finds no agent process, because watching nothing is not silence. A job that runs another sentinel is not watched, since that sentinel wakes the lead itself. A job progresses when a file its processes write as stdout or stderr grows (found with lsof, or /proc on Linux, wherever the harness put it), when its processes use more CPU than `--cpu-floor` of one core between samples (so idle timers and pollers do not count), or when a process with a command line the job has not run before starts (so a poll loop that runs the same commands is silence). Without lsof or /proc it counts CPU time and new processes only, and says so once.

Each job's threshold adapts: once it has shown `--events` progress events (default 3), it is `--multiple` (default 3) times its own longest gap between them, and never less than `--initial` (default 300 s), which also holds until then. A wrong value costs one extra question, never a kill. It samples every `--interval` seconds (default 5) and sleeps in between. When a job stays silent past its threshold, it prints one line per silent job (pid, what it runs, how long it is silent against its longest earlier gap, its last output line and output file) and exits 0. Read the job's output and processes, then stop a stuck job (your task-stop tool, or `verify.py stop <id>` for a verify script) or acknowledge an intentionally idle process with `ack <pid>`, which the session's silence sentinels never ask about again, and start it again. A restarted one learns each job's rhythm from scratch.

## Identity

One sentinel runs per label per session: its record in `~/.agents/sentinel/sessions/<agent>-<session>/` (`SENTINEL_HOME` overrides the folder) holds its pid and a random token, and a second one refuses to start. A sentinel started without `--token` re-executes itself under the same pid with a fresh one, so the token is on its own command line. A record is trusted only while that pid's command line carries the recorded token, and `stop` reads it again right before the signal (through a pidfd opened first, where the system has them), so a pid reused by another process, another session's sentinel included, is never taken for it or signaled. When `ps` fails, which processes run is unknown, never "none": a sentinel refuses to start over one it cannot rule out, `stop` signals nothing, and a running silence sentinel exits with an error after 3 failed samples in a row instead of watching blind.
