"""flyctl, run with the previews organization's token. Its output is the builder's and the app's, so it is printed as
data: GitHub Actions stops reading workflow commands while it prints."""
from __future__ import annotations

import dataclasses
import json
import os
import secrets
import subprocess
import threading
from typing import Callable, Optional

GONE = ("could not find app", "app not found")
_PRINTING = threading.Lock()


@dataclasses.dataclass(frozen=True)
class Done:
    code: int
    output: str


def untrusted(text: str, print_line: Callable[[str], None] = print) -> None:
    """Print `text` so that no line of it is read as a GitHub Actions workflow command."""
    if not text:
        return
    token = secrets.token_hex(16)
    with _PRINTING:
        print_line(f"::stop-commands::{token}")
        print_line(text.rstrip("\n"))
        print_line(f"::{token}::")


class Fly:
    def __init__(self, token: str, binary: str = "flyctl", run: Optional[Callable] = None, print_line: Callable[[str], None] = print):
        self.token, self.binary, self.print_line = token, binary, print_line
        self.run = run or self._run

    def _run(self, argv: list[str], cwd: Optional[str], timeout: int) -> Done:
        env = {key: value for key, value in os.environ.items() if not key.startswith(("GH_", "GITHUB_TOKEN", "PREVIEW_TEST", "PREVIEW_SECRETS", "ACTIONS_ID_TOKEN"))}
        env.update(FLY_API_TOKEN=self.token, FLY_NO_UPDATE_CHECK="1", NO_COLOR="1", FLY_NO_METRICS="1")
        try:
            done = subprocess.run(argv, cwd=cwd, env=env, capture_output=True, text=True, timeout=timeout, stdin=subprocess.DEVNULL)
            return Done(done.returncode, done.stdout + done.stderr)
        except subprocess.TimeoutExpired as e:
            partial = "".join(p.decode(errors="replace") if isinstance(p, bytes) else (p or "") for p in (e.stdout, e.stderr))
            return Done(124, partial + f"\n(timed out after {timeout} s)")

    def __call__(self, *args: str, cwd: Optional[str] = None, timeout: int = 900, quiet: bool = False) -> Done:
        done = self.run([self.binary, *args], cwd, timeout)
        if not quiet:
            untrusted(f"$ flyctl {' '.join(args[:3])} ... (exit {done.code})\n{done.output[-20000:]}", self.print_line)
        return done

    def show(self, text: str) -> None:
        untrusted(text, self.print_line)

    def apps(self, org: str) -> set[str]:
        done = self("apps", "list", "--org", org, "--json", quiet=True, timeout=120)
        if done.code:
            untrusted(done.output[-4000:], self.print_line)
            raise RuntimeError(f"flyctl could not list the apps of {org}")
        try:
            return {str(app.get("Name") or app.get("name")) for app in json.loads(done.output[done.output.find("["):])}
        except (ValueError, AttributeError):
            raise RuntimeError(f"flyctl listed the apps of {org} in a form this script does not read") from None

    def ensure_app(self, name: str, org: str, known: set[str]) -> None:
        if name in known:
            return
        done = self("apps", "create", name, "--org", org, timeout=120)
        if done.code and name not in self.apps(org):
            raise RuntimeError(f"Fly would not create the app {name} in {org}; the name may belong to another organization")
        known.add(name)

    def destroy(self, name: str) -> bool:
        """True once the app is gone, already gone included."""
        done = self("apps", "destroy", name, "--yes", timeout=120)
        return done.code == 0 or any(phrase in done.output.lower() for phrase in GONE)


FLYCTL_VERSION = "0.5.28"
FLYCTL_SHA256 = "e3a9b1e019f027358f007e438c86fd574078028d4dc5a94b73b4943fe5dba443"


def install_flyctl(into: str) -> str:
    """The pinned flyctl for Linux x86-64, its download checked against the checksum this file pins."""
    import hashlib
    import io
    import tarfile
    import urllib.request

    url = (f"https://github.com/superfly/flyctl/releases/download/v{FLYCTL_VERSION}/"
           f"flyctl_{FLYCTL_VERSION}_Linux_x86_64.tar.gz")
    with urllib.request.urlopen(url, timeout=120) as response:
        data = response.read()
    if hashlib.sha256(data).hexdigest() != FLYCTL_SHA256:
        raise RuntimeError(f"flyctl {FLYCTL_VERSION} did not match its pinned checksum")
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as tar:
        member = tar.getmember("flyctl")
        tar.extractall(into, members=[member], filter="data")
    path = os.path.join(into, "flyctl")
    os.chmod(path, 0o755)
    return path
