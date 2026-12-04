---
name: leftovers
description: "Find and stop the processes a session left running - dev servers, watchers, builds, and agent runs that outlive the work that started them and keep using CPU and ports. Use for /leftovers, or when another skill's cleanup step runs scripts/leftovers.py."
disable-model-invocation: true
---

# Leftovers

Paths like `../verify/SKILL.md` point to skills installed beside this one, relative to this file's folder.

Run `python3 scripts/leftovers.py --root <dir> ...` from the project's directory. It lists every process whose working directory or command line is under a root, plus this session's salvo runs and anything orphaned in a worktree of the repo (a launchd job such as a LaunchAgent is a service, not an orphan), and exits 1 while any remain. Add `--kill` to stop them: SIGTERM to each process group, then SIGKILL to survivors, then a rescan. It never counts itself or its ancestors, a process started since `--running-since <epoch>` (a delegate that is still running may own it), or a watcher the lead keeps on purpose, started with `VERIFY_LEAD=1` on its own command line. Exit 2 means the scan itself could not run, so say so instead of reading it as clean.

Other skills build on it: guard sweeps after every stopped background task, salvo stops what a run left in its workspace, eval-skill cleans an experiment, and the **verify** skill (`../verify/SKILL.md`) adds its verification directory to the roots in `verify.py leftovers`.

## Output

The script's report: what it killed, what still runs with its pid and command, and what it spared and why.
