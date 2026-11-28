"""The spend gate protocol, shared by guard's hook and every script that spends money.

A script that spends carries the marker line `# guard: spend-gate` near its top and calls require() before each paid call.
Guard's hook runs the script with GUARD_SPEND_ESTIMATE=1 to price the call and opens a ticket; the user approves it in
their own message or terminal, and the script consumes it. Copy this file unchanged into a skill that spends; guard's tests keep the copies identical. Stdlib only.
"""
import hashlib
import json
import os
import pathlib
import sys
import time

MARKER = "# guard: spend-gate"
ESTIMATE_ENV = "GUARD_SPEND_ESTIMATE"
TICKET_TTL_SECONDS = 900
CENT = 1e-9


def home():
    return pathlib.Path(os.environ.get("GUARD_HOME") or pathlib.Path.home() / ".agents" / "guard") / "spend"


def key(script, args, cwd):
    blob = json.dumps([os.path.realpath(script), list(args), os.path.realpath(cwd)], ensure_ascii=False)
    return hashlib.sha256(blob.encode()).hexdigest()[:16]


def _scope_key(scope):
    return hashlib.sha256(scope.encode()).hexdigest()[:16]


def ticket_path(ticket_id):
    return home() / "tickets" / f"{ticket_id}.json"


def _approval_path(scope):
    return home() / "scopes" / f"{_scope_key(scope)}.json"


def _read(path):
    try:
        return json.loads(path.read_text())
    except (OSError, ValueError):
        return None


def _write(path, data):
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    tmp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False))
    tmp.replace(path)


def estimating():
    return os.environ.get(ESTIMATE_ENV) == "1"


def ticket(ticket_id):
    found = _read(ticket_path(ticket_id))
    return found if found and found.get("expires", 0) > time.time() else None


def open_ticket(ticket_id, priced, status):
    """Record a priced call: `pending` until the user approves it, `approved` when an approval already covers it."""
    record = {"id": ticket_id, "status": status, "expires": time.time() + TICKET_TTL_SECONDS, **priced}
    _write(ticket_path(ticket_id), record)
    return record


def approval(scope):
    return _read(_approval_path(scope)) if scope else None


def covered(priced):
    """True when the user already approved a budget for this call's scope that leaves room for it."""
    found = approval(priced.get("scope"))
    budget = priced.get("budget_usd")
    if not found or budget is None or budget > found["limit_usd"] + CENT:
        return False
    return found["spent_usd"] + priced["usd"] <= found["limit_usd"] + CENT


def approve(ticket_id):
    found = ticket(ticket_id)
    if not found:
        raise SystemExit(f"no open spend ticket {ticket_id}; it expired or was used. Run the command again to price it.")
    found["status"], found["granted"] = "approved", True
    _write(ticket_path(ticket_id), found)
    return found


def pending():
    return [t for p in sorted((home() / "tickets").glob("*.json")) if (t := ticket(p.stem)) and t["status"] == "pending"]


def _usd(amount):
    return f"${amount:.2f}" if amount >= 0.01 or amount == 0 else f"${amount:.4f}".rstrip("0")


def describe(priced):
    if priced.get("ask") and priced["usd"] <= 0:
        return f"{priced['service']}: {priced['detail']}"
    text = f"up to {_usd(priced['usd'])} on {priced['service']} ({priced['detail']})"
    if priced.get("scope") and priced.get("budget_usd") is not None:
        text += f"; approving also approves a budget of {_usd(priced['budget_usd'])} for {priced['scope']}"
    return text


def _charge(priced, granted):
    scope = priced.get("scope")
    if not scope:
        return
    found = approval(scope) or {"scope": scope, "limit_usd": 0.0, "spent_usd": 0.0}
    if granted and priced.get("budget_usd") is not None:
        found["limit_usd"] = max(found["limit_usd"], float(priced["budget_usd"]))
    found["spent_usd"] = round(found["spent_usd"] + priced["usd"], 6)
    _write(_approval_path(scope), found)


def _confirm_on_terminal(priced):
    if not sys.stdin.isatty():
        return False
    try:
        with open("/dev/tty", "r+") as tty:
            tty.write(f"Approve {describe(priced)}? Type yes: ")
            tty.flush()
            return tty.readline().strip().lower() == "yes"
    except OSError:
        return False


def needs_approval(priced):
    return priced["usd"] > 0 or bool(priced.get("ask"))


def require(usd, service, detail, scope=None, budget_usd=None, ask=False):
    """Call before a paid call, or with ask=True before any action only the user may approve, such as publishing. In
    estimate mode print the price and exit; otherwise return only once the user approved."""
    priced = {"usd": round(float(usd), 6), "service": service, "detail": detail, "scope": scope,
              "budget_usd": None if budget_usd is None else float(budget_usd), "ask": ask}
    if estimating():
        print(json.dumps(priced, ensure_ascii=False))
        raise SystemExit(0)
    if not needs_approval(priced):
        return
    ticket_id = key(sys.argv[0], sys.argv[1:], os.getcwd())
    found = ticket(ticket_id)
    if found and found["status"] == "approved" and found["usd"] + CENT >= priced["usd"]:
        ticket_path(ticket_id).unlink(missing_ok=True)
        _charge(priced, granted=found.get("granted", False))
        return
    if _confirm_on_terminal(priced):
        _charge(priced, granted=True)
        return
    raise SystemExit(f"spend gate: {describe(priced)} needs the user's approval. Run it as an agent tool call "
                     f"with guard's hooks installed, so the user is asked, or let the user run it in their own terminal.")
