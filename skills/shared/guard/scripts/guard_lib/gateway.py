"""The skills gateway client, shared by every skill that spends through the gateway and by autorun, which asks it for a
run's spending grant. Copy this file unchanged into a skill that needs it; guard's tests keep the copies identical.

Where things live, so the same code runs on a laptop and in a cloud sandbox:
- The gateway's URL and this machine's bot token: SKILLS_GATEWAY_URL and BOT_TOKEN, else `config.json` in
  `~/.agents/gateway/` (GATEWAY_HOME overrides the folder), which `guard.py gateway connect` writes.
- A run's token, which lets the run spend what the owner allowed: SKILLS_RUN_TOKEN (a cloud orchestrator injects it),
  else the grant autorun saved for this agent session, else for the run AUTORUN_RUN names.
- The agent session a call works for: CLAUDE_CODE_SESSION_ID, CODEX_THREAD_ID, or GEMINI_SESSION_ID, sent with every call
  so the gateway's record of it joins that session's telemetry.
Stdlib only. Run as a script, `decided <ticket or grant id>` tells how the owner answered, for a sentinel to wait on.
"""
import json
import os
import pathlib
import sys
import time
import urllib.error
import urllib.request

USER_AGENT = "skills-gateway-client"
RUN_HEADER = "X-Skills-Run"
SESSION_HEADER = "X-Skills-Session"
AGENT_HEADER = "X-Skills-Agent"
SESSION_ENV = {"claude": "CLAUDE_CODE_SESSION_ID", "codex": "CODEX_THREAD_ID", "gemini": "GEMINI_SESSION_ID"}
RETRYABLE = {429, 500, 502, 503, 504}
AUTO = object()


class GatewayError(Exception):
    def __init__(self, message, status=None, body=None):
        super().__init__(message)
        self.status, self.body = status, body or {}


def home():
    return pathlib.Path(os.environ.get("GATEWAY_HOME") or pathlib.Path.home() / ".agents" / "gateway")


def _read(path):
    try:
        return json.loads(path.read_text())
    except (OSError, ValueError):
        return None


def _write(path, data):
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    tmp = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    tmp.write_text(json.dumps(data, indent=2) + "\n")
    os.chmod(tmp, 0o600)
    tmp.replace(path)


def config():
    """(url, token) of the gateway this machine uses, or None. A URL from the environment takes only BOT_TOKEN, so the
    saved token never reaches a gateway the saved config does not name."""
    if os.environ.get("SKILLS_GATEWAY_URL"):
        url, token = os.environ["SKILLS_GATEWAY_URL"], os.environ.get("BOT_TOKEN")
    else:
        saved = _read(home() / "config.json") or {}
        url, token = saved.get("url"), os.environ.get("BOT_TOKEN") or saved.get("token")
    return (url.rstrip("/"), token) if url and token else None


def save_config(url, token):
    _write(home() / "config.json", {"url": url.rstrip("/"), "token": token})


def session():
    """(agent, session id) of the agent session this process works for, or None; the gateway records each call under it."""
    return next(((agent, os.environ[var]) for agent, var in SESSION_ENV.items() if os.environ.get(var)), None)


def _session_files():
    return [home() / "sessions" / f"{agent}-{os.environ[var]}.json" for agent, var in SESSION_ENV.items() if os.environ.get(var)]


def run_token():
    """The token of the run this process works for, or None when it works for no run that may spend."""
    if os.environ.get("SKILLS_RUN_TOKEN"):
        return os.environ["SKILLS_RUN_TOKEN"]
    paths = _session_files()
    if os.environ.get("AUTORUN_RUN"):
        paths.append(home() / "runs" / f"{os.environ['AUTORUN_RUN']}.json")
    for path in paths:
        found = _read(path)
        if found and found.get("run_token"):
            return found["run_token"]
    return None


def save_grant(run, grant, sessions=()):
    """Record a run's grant for the run and for each (agent, session) working in it."""
    record = {"run": run, "grant": grant["grant"], "run_token": grant["run_token"], "approve_url": grant.get("approve_url")}
    _write(home() / "runs" / f"{run}.json", record)
    for agent, session in sessions:
        if agent and session:
            _write(home() / "sessions" / f"{agent}-{session}.json", record)


def grant_for_run(run):
    return _read(home() / "runs" / f"{run}.json")


def forget_grant(run):
    for path in [home() / "runs" / f"{run}.json", *(home() / "sessions").glob("*.json")]:
        found = _read(path)
        if found and found.get("run") == run:
            path.unlink(missing_ok=True)


def _send(method, url, headers, body, timeout):
    """(status, parsed JSON body) of one HTTP exchange; raises OSError when the gateway cannot be reached."""
    data = None if body is None else json.dumps(body, ensure_ascii=False).encode()
    request = urllib.request.Request(url, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            status, text = response.status, response.read().decode()
    except urllib.error.HTTPError as e:
        status, text = e.code, e.read().decode(errors="replace")
    try:
        return status, json.loads(text) if text else {}
    except ValueError:
        return status, {"message": text[:500]}


def call(method, path, body=None, run=AUTO, timeout=120, attempts=3):
    """The gateway's JSON answer to one request; raises GatewayError with the gateway's own message otherwise. run=AUTO
    sends this process's run token when it has one; pass a token, or None to send none."""
    found = config()
    if not found:
        raise GatewayError("no skills gateway is connected; the user runs `guard.py gateway connect --url <url> --token <token>`")
    url, token = found
    headers = {"Authorization": f"Bearer {token}", "User-Agent": USER_AGENT, "Content-Type": "application/json"}
    run = run_token() if run is AUTO else run
    if run:
        headers[RUN_HEADER] = run
    working_for = session()
    if working_for:
        headers[AGENT_HEADER], headers[SESSION_HEADER] = working_for
    for attempt in range(attempts):
        last = attempt == attempts - 1
        try:
            status, answer = _send(method, f"{url}{path}", headers, body, timeout)
        except OSError as e:
            if not last:
                time.sleep(2 ** attempt)
                continue
            raise GatewayError(f"the gateway at {url} did not answer: {e}") from None
        if status in RETRYABLE and not last:
            time.sleep(2 ** attempt)
            continue
        if 200 <= status < 300:
            return answer
        problems = "; ".join(answer.get("problems") or [])
        error = answer.get("error")
        message = answer.get("message") or answer.get("status_message") or (error.get("message") if isinstance(error, dict) else error) or f"HTTP {status}"
        raise GatewayError(message + (f" ({problems})" if problems else ""), status, answer)


DECIDED = {"approved": 0, "active": 0, "pending": 1}


def decided(id):
    """The owner's answer to this machine's ticket (t_...) or grant (g_...): approved, denied, expired, pending, active,
    or ended."""
    return call("GET", f"/v1/{'grants' if id.startswith('g_') else 'tickets'}/{id}", run=None, attempts=1)["status"]


def wait_command(id, ask_after=None):
    """The sentinel arguments that wake an agent once the owner answers `id`, so the owner never has to tell it."""
    options = f" --ask-after {ask_after}" if ask_after else ""
    return f"until --exit 0 --exit 3 --every 5s --confirm 1{options} -- python3 {pathlib.Path(__file__).resolve()} decided {id}"


def main(argv):
    if len(argv) != 2 or argv[0] != "decided":
        sys.exit("usage: gateway.py decided <ticket or grant id>")
    try:
        status = decided(argv[1])
    except GatewayError as e:
        print(f"gateway: {e}")
        return 3 if e.status in (401, 403, 404) else 2
    print(status)
    return DECIDED.get(status, 3)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
