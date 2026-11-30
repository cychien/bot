"""Register agent hooks through the installed hook-runtime skill, so the rules its rule sets ship are enforced."""
import subprocess
import sys

from . import agents

RUNTIME = "hook-runtime"


def runtime():
    path = agents.store() / RUNTIME / "scripts" / "hook_runtime.py"
    return path if path.is_file() else None


def _run(command, agent_names, capture):
    flags = [f for name in agent_names for f in ("--agent", name)]
    return subprocess.run([sys.executable, str(runtime()), command, *flags], capture_output=capture, text=True)


def install(agent_names):
    return _run("install", agent_names, capture=False).returncode == 0


def problems(agent_names):
    r = _run("check", agent_names, capture=True)
    return [] if r.returncode == 0 else [line[2:] for line in r.stderr.splitlines() if line.startswith("- ")] or [r.stderr.strip()]


def uninstall(agent_names):
    _run("uninstall", agent_names, capture=False)
