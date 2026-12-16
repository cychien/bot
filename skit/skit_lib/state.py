"""What skit installed, kept in `~/.agents/skit/state.json` (`SKIT_HOME` overrides the folder)."""
import contextlib
import fcntl
import json
import os
import pathlib

VERSION = 1


def home():
    return pathlib.Path(os.environ.get("SKIT_HOME") or pathlib.Path.home() / ".agents" / "skit")


def path():
    return home() / "state.json"


def empty():
    return {"version": VERSION, "source": None, "commit": None, "selections": [], "agents": [], "hooks": True, "skills": {}, "instructions": None,
            "instructions_on": True}


def load():
    try:
        data = json.loads(path().read_text())
    except FileNotFoundError:
        return empty()
    except ValueError as e:
        raise SystemExit(f"skit: {path()} is not valid JSON ({e}). Fix or delete it, then run `skit install` again.") from None
    if data.get("version") != VERSION:
        raise SystemExit(f"skit: {path()} has state version {data.get('version')}, and this skit reads version {VERSION}. Run `skit update`.")
    return {**empty(), **data}


def save(data):
    home().mkdir(parents=True, exist_ok=True)
    tmp = path().with_name(f".state.{os.getpid()}.tmp")
    tmp.write_text(json.dumps(data, indent=2, ensure_ascii=False, sort_keys=True) + "\n")
    tmp.replace(path())


@contextlib.contextmanager
def locked():
    """Hold skit's lock for a whole command, so two installs never interleave their moves."""
    home().mkdir(parents=True, exist_ok=True)
    with open(home() / "lock", "w") as handle:
        try:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise SystemExit("skit: another skit command is running; wait for it to finish.") from None
        yield
