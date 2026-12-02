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
from typing import Callable

from . import runner

LABEL = "com.skills.land-runner"


def plist_path() -> pathlib.Path:
    return pathlib.Path.home() / "Library" / "LaunchAgents" / f"{LABEL}.plist"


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


def install(content: bytes, run: Callable = subprocess.run) -> str:
    """Write the plist and (re)start the job. What it did, in one line."""
    if sys.platform != "darwin":
        return "the runner installs as a LaunchAgent on macOS only; elsewhere run `land.py runner run` in the foreground"
    (runner.home() / "logs").mkdir(parents=True, exist_ok=True)
    target = plist_path()
    target.parent.mkdir(parents=True, exist_ok=True)
    old = target.read_bytes() if target.exists() else None
    run(["launchctl", "bootout", f"{domain()}/{LABEL}"], capture_output=True)
    target.write_bytes(content)
    done = run(["launchctl", "bootstrap", domain(), str(target)], capture_output=True, text=True)
    if done.returncode:
        if old is not None:
            target.write_bytes(old)
            run(["launchctl", "bootstrap", domain(), str(target)], capture_output=True)
        else:
            target.unlink(missing_ok=True)
        raise OSError(f"launchctl bootstrap failed ({(done.stderr or done.stdout).strip()}); the runner as it was is back")
    return f"installed {target} and started {LABEL}"


def uninstall(run: Callable = subprocess.run) -> str:
    run(["launchctl", "bootout", f"{domain()}/{LABEL}"], capture_output=True)
    plist_path().unlink(missing_ok=True)
    return f"stopped {LABEL} and removed {plist_path()}"


def running(run: Callable = subprocess.run) -> bool:
    return run(["launchctl", "print", f"{domain()}/{LABEL}"], capture_output=True).returncode == 0
