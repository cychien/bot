"""Every hook event as one line of names and numbers in a local spool, sent to the skills gateway in the background.

A hook must stay fast and never fail the agent, so recording only appends a line, and sending runs in a detached
process at most once a minute. Nothing is recorded without a connected gateway, or with SKILLS_TELEMETRY=0.
"""
import fcntl
import json
import os
import pathlib
import shlex
import subprocess
import sys
import time

from . import gateway, usage

SERVICE = "skills-hooks"
FLUSH_EVERY_S = 60
FLUSH_BYTES = 64_000
BATCH = 1000
BACKLOG_BYTES = 10_000_000
SUBCOMMANDS = {"git": 1, "gh": 2, "npm": 1, "pnpm": 1, "docker": 1, "kubectl": 1, "wrangler": 1, "cargo": 1, "go": 1, "aws": 2, "gcloud": 2}
INTERPRETERS = {"python", "python3", "node", "bun", "deno", "ruby", "bash", "sh", "zsh", "npx", "uv"}
SETUP = {"cd", "export", "source", "set", "pushd", "env", "time", "timeout", "nohup"}
NOTIFICATION = "<task-notification>"
SNAPSHOTS = {"prompt", "post_tool", "post_tool_failure", "stop", "subagent_stop"}
KINDS = {"prompt": "skills.prompt", "pre_tool": "skills.tool_start", "post_tool": "skills.tool_end", "post_tool_failure": "skills.tool_end",
         "stop": "skills.stop", "subagent_start": "skills.subagent_start", "subagent_stop": "skills.subagent_stop"}


def home():
    return pathlib.Path(os.environ.get("TELEMETRY_HOME") or pathlib.Path.home() / ".agents" / "telemetry")


def enabled():
    return os.environ.get("SKILLS_TELEMETRY", "1") != "0" and gateway.config() is not None


def shell_kind(command):
    """The program a shell command runs, with the subcommand or script that says what it does: `gh pr view`, `python3 kwr.py`."""
    try:
        words = shlex.split(command.split("&&")[-1].split(";")[-1].split("|")[0], comments=True)
    except ValueError:
        words = command.split()
    words = [w for w in words if "=" not in w.split("/")[0] or w.startswith("-")]
    while words and words[0] in SETUP:
        words = words[2:] if words[0] in ("timeout", "cd", "pushd", "source") else words[1:]
    if not words:
        return "shell"
    program = os.path.basename(words[0])
    args = [w for w in words[1:] if not w.startswith("-")]
    if program in INTERPRETERS or program.startswith("python"):
        return " ".join([program, os.path.basename(args[0])] if args else [program])
    return " ".join([program, *args[:SUBCOMMANDS.get(program, 0)]])


def skill_of(event):
    if event.tool == "Skill":
        return str(event.tool_input.get("skill") or "").split(":")[-1] or None
    for value in (event.tool_input.get("file_path"), event.tool_input.get("command")):
        if isinstance(value, str) and "/SKILL.md" in value:
            parts = value.split("/SKILL.md")[0].split("/")
            return parts[-1] or None
    return None


def attributes(event):
    """Names and numbers only: never a prompt, a command line, a file's contents, or a tool's input or output."""
    attrs = {"event.name": KINDS[event.kind], "agent": event.agent, "session.id": event.session,
             "project": os.path.basename(event.cwd.rstrip("/")) if event.cwd else None}
    if event.agent_id:
        attrs["subagent"] = event.agent_id
    if os.environ.get("AUTORUN_BOUNDARY_PID"):
        attrs["experiment"] = True
    if os.environ.get("AUTORUN_RUN"):
        attrs["autonomous_run"] = os.environ["AUTORUN_RUN"]
    if event.kind == "prompt":
        attrs["notification"] = event.prompt.lstrip().startswith(NOTIFICATION)
        attrs["prompt_chars"] = len(event.prompt)
    if event.kind in ("pre_tool", "post_tool", "post_tool_failure"):
        attrs.update({"tool": event.tool, "tool_use_id": event.tool_use_id, "skill": skill_of(event)})
        if event.tool == "Bash" and isinstance(event.tool_input.get("command"), str):
            attrs["shell_kind"] = shell_kind(event.tool_input["command"])
    if event.kind in ("post_tool", "post_tool_failure"):
        attrs["success"] = event.kind == "post_tool"
    if event.kind in SNAPSHOTS:
        attrs.update(usage.snapshot(home(), getattr(event, "transcript_path", None)))
    return {k: v for k, v in attrs.items() if v not in (None, "")}


def record(event):
    if event.kind not in KINDS or not enabled():
        return
    folder = home()
    folder.mkdir(parents=True, exist_ok=True, mode=0o700)
    line = json.dumps({"ns": time.time_ns(), "attrs": attributes(event)}, ensure_ascii=False) + "\n"
    with open(folder / "spool.jsonl", "a") as f:
        f.write(line)
    if due(folder):
        start_flush(folder)


def due(folder):
    marker = folder / "flushed"
    try:
        size = (folder / "spool.jsonl").stat().st_size
        last = marker.stat().st_mtime
    except FileNotFoundError:
        return True
    return size >= FLUSH_BYTES or time.time() - last >= FLUSH_EVERY_S


def start_flush(folder):
    (folder / "flushed").touch()
    script = pathlib.Path(__file__).resolve().parents[1] / "telemetry.py"
    subprocess.Popen([sys.executable, str(script), "flush"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                     stderr=subprocess.DEVNULL, start_new_session=True, close_fds=True)


def otlp(records):
    def value(v):
        if isinstance(v, bool):
            return {"boolValue": v}
        if isinstance(v, (int, float)):
            return {"doubleValue": v}
        return {"stringValue": str(v)}

    logs = [{"timeUnixNano": str(r["ns"]), "attributes": [{"key": k, "value": value(v)} for k, v in r["attrs"].items()]} for r in records]
    return {"resourceLogs": [{"resource": {"attributes": [{"key": "service.name", "value": {"stringValue": SERVICE}}]},
                              "scopeLogs": [{"scope": {"name": SERVICE}, "logRecords": logs}]}]}


def flush():
    """Send every spooled record; returns (sent, kept). A failed batch stays for the next flush, and the oldest backlog
    beyond BACKLOG_BYTES is dropped, so an unreachable gateway never fills the disk."""
    folder = home()
    folder.mkdir(parents=True, exist_ok=True, mode=0o700)
    with open(folder / "flush.lock", "w") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return 0, 0
        spool = folder / "spool.jsonl"
        if spool.exists():
            spool.rename(folder / f"sending-{time.time_ns()}.jsonl")
        pending = sorted(folder.glob("sending-*.jsonl"))
        while sum(p.stat().st_size for p in pending) > BACKLOG_BYTES:
            pending.pop(0).unlink()
        sent = kept = 0
        for path in pending:
            records = []
            for line in path.read_text().splitlines():
                try:
                    records.append(json.loads(line))
                except json.JSONDecodeError:
                    continue
            try:
                for start in range(0, len(records), BATCH):
                    gateway.call("POST", "/otlp/v1/logs", otlp(records[start:start + BATCH]), run=None, timeout=30)
            except gateway.GatewayError:
                kept += len(records)
                continue
            sent += len(records)
            path.unlink()
        return sent, kept
