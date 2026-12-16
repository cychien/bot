"""sprites2: the one client of the Sprites 2 control plane and of guest SSH, both plain `ssh` to sprites.dev with the
laptop's approved key.

Control-plane commands answer NDJSON, and some answer 0 (or a stream's 200) on failure, so every answer is read to its
last line and a line with `"type": "error"` raises Failed with its code, message, and request id.
"""
import json
import pathlib
import shlex

HERE = pathlib.Path(__file__).resolve().parent
CONFIG = HERE / "sprites.json"
HOST = "sprites.dev"
SSH = ["ssh", "-T", "-o", "BatchMode=yes"]
SCP = ["scp", "-q", "-o", "BatchMode=yes"]
LABEL_MAX = 63


class Failed(Exception):
    def __init__(self, message, code=None):
        super().__init__(message)
        self.code = code


def default_org():
    return json.loads(CONFIG.read_text())["org"]


def guest_user(sprite, org):
    return f"{sprite}--default--{org}"


def service_url(sprite, service, org):
    """`https://<service>--<sprite>--default--<org>.sprites.app`, the URL of one of the Sprite's HTTP services."""
    label = f"{service}--{guest_user(sprite, org)}"
    if len(label) > LABEL_MAX:
        raise Failed(f"{label}: longer than the {LABEL_MAX} characters a host label holds")
    return f"https://{label}.sprites.app"


def events(text, step):
    """The answer's JSON lines, or Failed naming the error line or the first line that is not JSON."""
    found = []
    for line in filter(None, (line.strip() for line in text.splitlines())):
        try:
            event = json.loads(line)
        except ValueError:
            raise Failed(f"{step}: the control plane answered {line!r}") from None
        if isinstance(event, dict) and (event.get("type") == "error" or "type" not in event and "error" in event):
            error = event.get("error")
            if not isinstance(error, dict):
                error = {"code": event.get("code"), "message": error or event.get("message"),
                         "request_id": event.get("request_id")}
            request = f", request {error['request_id']}" if error.get("request_id") else ""
            raise Failed(f"{step}: {error.get('code')}: {error.get('message')}{request}", error.get("code"))
        found.append(event)
    return found


class Sprites:
    """One organization's control plane and its Sprites' guests, through a runner that runs or prints each command."""

    def __init__(self, runner, org):
        self.runner, self.org = runner, org

    def control(self, step, *words):
        """The command's events. Its words are joined into the one line the control plane splits again."""
        code, out = self.runner.run([*SSH, f"{self.org}@{HOST}", shlex.join(words)], capture=True)
        found = events(out, step)
        if code != 0:
            raise Failed(f"{step} failed (exit {code})")
        return found

    def get(self, sprite):
        """The Sprite as `sprite get` shows it, or None when there is none of that name."""
        try:
            found = self.control(f"reading {sprite}", "sprite", "get", sprite)
        except Failed as e:
            if e.code == "not_found":
                return None
            raise
        return found[-1].get("data", found[-1]) if found else None

    def guest(self, step, sprite, argv, stdin=None, ok=(0,)):
        """Run `argv` in the Sprite as its user, the terminal passed through, `stdin` from a file when given; its exit."""
        code, _ = self.runner.run([*SSH, f"{guest_user(sprite, self.org)}@{HOST}", shlex.join(argv)], stdin=stdin)
        if code not in ok:
            raise Failed(f"{step} failed (exit {code})")
        return code

    def guest_output(self, step, sprite, argv):
        """What `argv` prints in the Sprite, as its user."""
        code, out = self.runner.run([*SSH, f"{guest_user(sprite, self.org)}@{HOST}", shlex.join(argv)], capture=True)
        if code != 0:
            raise Failed(f"{step} failed (exit {code})")
        return out

    def upload(self, step, sprite, local, remote):
        code, _ = self.runner.run([*SCP, str(local), f"{guest_user(sprite, self.org)}@{HOST}:{remote}"])
        if code != 0:
            raise Failed(f"{step} failed (exit {code})")
