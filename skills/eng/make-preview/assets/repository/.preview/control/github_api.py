"""GitHub's REST API with the job's token, stdlib only. `send(method, url, body, accept) -> (status, bytes)` is the one
place HTTP happens, so tests replace it."""
from __future__ import annotations

import json
import urllib.error
import urllib.request
from typing import Callable, Optional

ACCEPT = "application/vnd.github+json"


class GitHubError(RuntimeError):
    pass


class GitHub:
    def __init__(self, token: str, slug: str, base: str = "https://api.github.com", send: Optional[Callable] = None):
        self.token, self.slug, self.base = token, slug, base.rstrip("/")
        self.send = send or self._urlopen

    def _urlopen(self, method: str, url: str, body: Optional[bytes], accept: str) -> tuple[int, bytes]:
        request = urllib.request.Request(url, data=body, method=method, headers={
            "Authorization": f"Bearer {self.token}", "Accept": accept, "User-Agent": "land-preview",
            "X-GitHub-Api-Version": "2022-11-28", **({"Content-Type": "application/json"} if body is not None else {})})
        try:
            with urllib.request.urlopen(request, timeout=60) as response:
                return response.status, response.read()
        except urllib.error.HTTPError as e:
            return e.code, e.read()

    def call(self, method: str, path: str, body: Optional[object] = None, accept: str = ACCEPT) -> tuple[int, object]:
        """(status, decoded JSON or None). `path` is relative to the repository unless it starts with `/`."""
        url = f"{self.base}{path}" if path.startswith("/") else f"{self.base}/repos/{self.slug}/{path}"
        status, raw = self.send(method, url, None if body is None else json.dumps(body).encode(), accept)
        try:
            return status, json.loads(raw) if raw else None
        except ValueError:
            return status, None

    def ok(self, method: str, path: str, body: Optional[object] = None, expect: tuple[int, ...] = (200, 201, 204)) -> object:
        status, data = self.call(method, path, body)
        if status not in expect:
            message = data.get("message") if isinstance(data, dict) else ""
            raise GitHubError(f"{method} {path.split('?')[0]}: HTTP {status} {message}"[:300])
        return data

    def pages(self, path: str, limit: int = 3000) -> list:
        joiner = "&" if "?" in path else "?"
        items: list = []
        page = 1
        while True:
            batch = self.ok("GET", f"{path}{joiner}per_page=100&page={page}")
            items += batch
            if len(batch) < 100 or len(items) >= limit:
                return items
            page += 1

    def raw(self, path: str, accept: str) -> bytes:
        url = f"{self.base}/repos/{self.slug}/{path}"
        status, data = self.send("GET", url, None, accept)
        if status != 200:
            raise GitHubError(f"GET {path.split('?')[0]}: HTTP {status}")
        return data
