"""A run's grant from the gateway: asked for when the run starts and ended when the run ends, so the user allows
the run's paid calls and the user-only commands it needs (such as its deploy) once, instead of one by one, and never past
the run."""
from . import gateway


def _usd(amount):
    return f"${amount:.2f}" if amount >= 0.01 or amount == 0 else f"${amount:.4f}".rstrip("0")


def request(run, agent, session, label, spend, allow=()):
    """Ask the gateway to let this run spend up to (dollars, which paid calls they count) and run the exact user-only
    commands in `allow`; the line telling the agent what to show the user, or None when there is nothing to say."""
    allow = list(allow)
    if not gateway.config():
        return ("Allowed commands: no gateway is connected, so nobody can allow these for the run; each one is left for "
                "the user unless a reviewer approves it.") if allow else None
    if gateway.grant_for_run(run.id):
        return None
    if not spend and not allow:
        return ("Spending: this run asked for no spending grant, so each paid call waits for the user's passkey and the run "
                "works from free sources. If it needs paid calls, price them and repeat this start with --spend and --spend-basis.")
    body = {"run": run.id, "label": label, "cap_usd": spend[0] if spend else 0, "basis": spend[1] if spend else "", "commands": allow}
    try:
        grant = gateway.call("POST", "/v1/grants", body, run=None)
    except gateway.GatewayError as e:
        return f"Spending: the gateway refused a grant for this run ({e}), so each paid call waits for the user's passkey."
    gateway.save_grant(run.id, grant, [(agent, session)])
    with run.update() as d:
        d["grant"] = grant["grant"]
    if grant.get("status") == "active":
        return (f"Spending: this run may spend up to {_usd(spend[0])} without the user's review, within the daily budget "
                "the gateway keeps for runs; make its paid calls as the work needs them.")
    asks = " and ".join(filter(None, [spend and f"to spend up to {_usd(spend[0])}", allow and f"to run {len(allow)} command(s) only the user may allow"]))
    return (f"Spending: this run asks {asks}. Show the user this link now, while they are here; a push "
            f"went to their phone too: {grant['approve_url']}. Then run the sentinel skill's `sentinel.py "
            f"{gateway.wait_command(grant['grant'], ask_after='30m')}` in the background and work on what needs neither. "
            "Make paid calls and run those commands once it wakes you with exit 0; on exit 3 the user declined, and if it asks "
            "after 30 minutes, stop it: either way finish without them and say so in the report.")


def allows(run, command):
    """Whether the user allowed this run to execute this exact command, on its grant page."""
    found = gateway.grant_for_run(run.id)
    if not found:
        return False
    try:
        grant = gateway.call("GET", "/v1/grants/current", run=found["run_token"], timeout=10, attempts=1)
    except gateway.GatewayError:
        return False
    return grant.get("status") == "active" and command in (grant.get("commands") or [])


def end(run):
    """End the run's grant at the gateway and forget its token; the outcome in words, or None when the run had none."""
    found = gateway.grant_for_run(run.id)
    if not found:
        return None
    try:
        ended = gateway.call("POST", "/v1/grants/current/end", run=found["run_token"])
        outcome = f"its spending grant ended after {_usd(float(ended.get('spent_usd') or 0))}"
    except gateway.GatewayError as e:
        outcome = f"its spending grant could not be ended ({e}); end {found['grant']} on the gateway's admin page"
    gateway.forget_grant(run.id)
    return outcome
