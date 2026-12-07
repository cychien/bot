"""The runner as a per-user LaunchAgent: `land.py runner run` started at login and kept alive by launchd.

launchd gives its jobs a PATH of /usr/bin:/bin:/usr/sbin:/sbin (no node, the system python), so the plist carries the
PATH of the owner's login shell at install time, and runs land with the interpreter that ran the install (research,
second prototype 5). macOS only; elsewhere `runner run` works in the foreground.
"""
from __future__ import annotations

import os
import pathlib
import plistlib
import subprocess
import sys
import time
from typing import Callable

from . import runner

LABEL = "com.skills.land-runner"
BOOTSTRAP_TRIES = 5


def plist_path() -> pathlib.Path:
    return pathlib.Path.home() / "Library" / "LaunchAgents" / f"{LABEL}.plist"


UNSUPPORTED = ("no LaunchAgent off macOS: `land.py runner run` serves the inbox in the foreground, and "
               "`land.py runner drain` works what it holds now")


def supported() -> bool:
    return sys.platform == "darwin"


def login_path(run: Callable = subprocess.run) -> str:
    """The PATH the owner's login shell sets, which is what their agent CLIs need."""
    shell = os.environ.get("SHELL") or "/bin/zsh"
    done = run([shell, "-lc", 'printf %s "$PATH"'], capture_output=True, text=True, timeout=30)
    return done.stdout.strip() or os.environ.get("PATH", "")


def plist(path_env: str, python: str = sys.executable) -> bytes:
    logs = runner.home() / "logs"
    return plistlib.dumps({
        "Label": LABEL,
        "ProgramArguments": [python, str(runner.LAND_SCRIPT), "runner", "run"],
        "RunAtLoad": True,
        "KeepAlive": True,
        "ProcessType": "Background",
        "EnvironmentVariables": {"PATH": path_env, "PYTHONUNBUFFERED": "1"},
        "StandardOutPath": str(logs / "runner.log"),
        "StandardErrorPath": str(logs / "runner.log"),
        "WorkingDirectory": str(runner.home()),
    })


def domain() -> str:
    return f"gui/{os.getuid()}"


def bootstrap(target: pathlib.Path, run: Callable, sleep: Callable[[float], None]) -> subprocess.CompletedProcess:
    """`launchctl bootstrap`, tried again a second apart: launchd finishes a `bootout` after the call returns, and a
    bootstrap before that fails."""
    for attempt in range(BOOTSTRAP_TRIES):
        done = run(["launchctl", "bootstrap", domain(), str(target)], capture_output=True, text=True)
        if done.returncode == 0:
            return done
        if attempt + 1 < BOOTSTRAP_TRIES:
            sleep(1)
    return done


def install(content: bytes, run: Callable = subprocess.run, sleep: Callable[[float], None] = time.sleep,
            restore: Callable[[], None] = lambda: None) -> str:
    """Write the plist and (re)start the job. What it did, in one line; OSError saying what runs now when it failed.
    `restore` puts the runner.json of before back first, so a runner launchd starts again never reads the new one."""
    (runner.home() / "logs").mkdir(parents=True, exist_ok=True)
    target = plist_path()
    target.parent.mkdir(parents=True, exist_ok=True)
    old = target.read_bytes() if target.exists() else None
    run(["launchctl", "bootout", f"{domain()}/{LABEL}"], capture_output=True)
    target.write_bytes(content)
    done = bootstrap(target, run, sleep)
    if done.returncode == 0:
        return f"installed {target} and started {LABEL}"
    why = f"launchctl bootstrap failed ({(done.stderr or done.stdout or '').strip()})"
    restore()
    if old is None:
        target.unlink(missing_ok=True)
        raise OSError(f"{why}; nothing is installed")
    target.write_bytes(old)
    back = bootstrap(target, run, sleep)
    if back.returncode:
        raise OSError(f"{why}, and the runner as it was did not start again ({(back.stderr or back.stdout or '').strip()}); "
                      f"no runner runs until the next login or install")
    raise OSError(f"{why}; the runner as it was is back")


def uninstall(run: Callable = subprocess.run) -> str:
    """Stop the job and remove its plist; OSError, with the plist kept, while launchd still runs it."""
    done = run(["launchctl", "bootout", f"{domain()}/{LABEL}"], capture_output=True, text=True)
    if done.returncode and running(run):
        raise OSError(f"launchctl bootout failed ({(done.stderr or done.stdout or '').strip()}); {LABEL} still runs, and "
                      f"{plist_path()} is kept")
    plist_path().unlink(missing_ok=True)
    return f"stopped {LABEL} and removed {plist_path()}"


def running(run: Callable = subprocess.run) -> bool:
    return run(["launchctl", "print", f"{domain()}/{LABEL}"], capture_output=True).returncode == 0
