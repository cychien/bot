"""A session's running token totals, read from its transcript a little at a time.

Each snapshot reads only what the transcript gained since the last one, so a hook stays fast on a long session. Claude
Code's transcript gives each assistant message's usage, counted once per message id, plus the transcripts its subagents
write beside it; Codex's gives its own running total.
"""
import fcntl
import hashlib
import json
import pathlib

TOTALS = ("input_tokens", "output_tokens", "cache_read_tokens", "cache_creation_tokens")
CLAUDE = {"input_tokens": "input_tokens", "output_tokens": "output_tokens", "cache_read_input_tokens": "cache_read_tokens",
          "cache_creation_input_tokens": "cache_creation_tokens"}


def _files(transcript):
    main = pathlib.Path(transcript)
    return [main, *sorted((main.parent / main.stem / "subagents").glob("*.jsonl"))]


def _read_new(path, entry):
    """Complete lines added since entry's offset; a line still being written waits for the next snapshot."""
    try:
        with open(path, "rb") as f:
            f.seek(entry.get("offset", 0))
            chunk = f.read()
    except OSError:
        return []
    end = chunk.rfind(b"\n") + 1
    entry["offset"] = entry.get("offset", 0) + end
    return chunk[:end].decode("utf-8", errors="ignore").splitlines()


def _apply(state, entry, line):
    try:
        e = json.loads(line)
    except json.JSONDecodeError:
        return
    payload = e.get("payload") or {}
    if payload.get("type") == "token_count":
        total = (payload.get("info") or {}).get("total_token_usage") or {}
        state["totals"].update({"input_tokens": total.get("input_tokens", 0), "output_tokens": total.get("output_tokens", 0),
                                "cache_read_tokens": total.get("cached_input_tokens", 0)})
        return
    message = e.get("message") or {}
    usage = message.get("usage") if e.get("type") == "assistant" else None
    if not isinstance(usage, dict) or (message.get("id") and message.get("id") == entry.get("last_id")):
        return
    entry["last_id"] = message.get("id")
    for source, total in CLAUDE.items():
        state["totals"][total] += int(usage.get(source) or 0)
    if message.get("model") and not entry.get("subagent"):
        state["model"] = message["model"]


def snapshot(home, transcript):
    """{"session.input_tokens": ..., ...} for the session this transcript belongs to, or {} when it cannot be read."""
    if not transcript or not pathlib.Path(transcript).is_file():
        return {}
    folder = home / "usage"
    folder.mkdir(parents=True, exist_ok=True, mode=0o700)
    path = folder / (hashlib.sha256(str(transcript).encode()).hexdigest()[:24] + ".json")
    with open(path, "a+") as f:
        fcntl.flock(f, fcntl.LOCK_EX)
        f.seek(0)
        try:
            state = json.loads(f.read() or "{}")
        except json.JSONDecodeError:
            state = {}
        state.setdefault("files", {})
        state.setdefault("totals", dict.fromkeys(TOTALS, 0))
        for n, file in enumerate(_files(transcript)):
            entry = state["files"].setdefault(str(file), {"subagent": n > 0})
            for line in _read_new(file, entry):
                _apply(state, entry, line)
        f.seek(0)
        f.truncate()
        f.write(json.dumps(state))
    found = {f"session.{k}": v for k, v in state["totals"].items()}
    if state.get("model"):
        found["session.model"] = state["model"]
    return found
