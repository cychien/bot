"""Readiness means the exact release has finished starting: the health route answers 200 to a browser's Accept with
the head's revision in X-Preview-Revision."""
from __future__ import annotations

import http.client
import time
import urllib.error
import urllib.request
from typing import Callable

from contracts import Live, StageFailure

STARTING = (429, 502, 503, 504)
POLL_S = 2.0
FAILURE_CHECK_S = 10.0


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def probe(url: str) -> tuple[int, str]:
    """(status, X-Preview-Revision) of one GET; status 0 when nothing answered."""
    request = urllib.request.Request(url, headers={"Accept": "text/html", "User-Agent": "land-preview"})
    opener = urllib.request.build_opener(_NoRedirect)
    try:
        with opener.open(request, timeout=15) as response:
            return response.status, response.headers.get("X-Preview-Revision", "")
    except urllib.error.HTTPError as e:
        return e.code, e.headers.get("X-Preview-Revision", "") if e.headers else ""
    except (urllib.error.URLError, http.client.HTTPException, OSError):
        return 0, ""


def wait_ready(target: Live, deadline: float, probe: Callable[[str], tuple[int, str]] = probe,
               clock: Callable[[], float] = time.monotonic, sleep: Callable[[float], None] = time.sleep,
               failed: Callable[[], str | None] = lambda: None) -> None:
    """Return once the target's health route answers 200 at its revision; raise StageFailure("boot") when it answers
    anything but a starting response, `failed` names a boot stage that failed, or the deadline passes. A 200 at another
    revision is the previous release still serving, so it is waited out too."""
    url = target.origin + target.surface.health_path
    last = "nothing answered"
    next_check = clock() + FAILURE_CHECK_S

    def stage_failed() -> None:
        why = failed()
        if why:
            raise StageFailure("boot", f"target {target.name}: {why}")

    while True:
        status, revision = probe(url)
        if status == 200 and revision == target.revision:
            return
        if status == 200:
            last = f"it answered for revision {revision or '(none)'}, not {target.revision}"
        elif status and status not in STARTING:
            raise StageFailure("boot", f"target {target.name}: {target.surface.health_path} answered HTTP {status}")
        elif status:
            last = f"it answered HTTP {status}"
        if clock() >= next_check:
            stage_failed()
            next_check = clock() + FAILURE_CHECK_S
        if clock() >= deadline:
            stage_failed()
            raise StageFailure("boot", f"target {target.name}: {target.surface.health_path} was not ready in time; {last}")
        sleep(POLL_S)
