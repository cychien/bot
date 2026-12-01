"""All of land's traffic with GitHub as the App bot, and the only place a bot token exists.

`Bot` asks the skills gateway for an installation token for one repository and one access level and holds it in this
process's memory. The token is never printed, logged, put on a command line, or written to disk.

What the bot can do is fixed by the gateway, not here: `read` for probes; `write` (contents, pull requests, issues) only
for a repository whose default branch the gateway found behind the land ruleset. No token ever carries checks,
statuses, workflows, actions write, or administration, so the bot cannot answer `land/policy`, edit a workflow, rerun a
run, or touch the ruleset.
"""
from __future__ import annotations

import datetime
import time
import types
from typing import Literal, Optional

from . import model, siblings

MINT_PATH = "/v1/github/installation-token"
TIMEOUT_S = 20
REUSE_MARGIN_S = 5 * 60
REFUSED = ("not_gated", "not_installed")

Access = Literal["read", "write"]


class GitHubError(Exception):
    """GitHub or the gateway refused. `status` is the HTTP status; `transient` says a retry may work (5xx, timeout)."""

    def __init__(self, message: str, status: Optional[int] = None, transient: bool = False):
        super().__init__(message)
        self.status, self.transient = status, transient


class NotGated(GitHubError):
    """The gateway would not mint the token: `reason` is `not_installed` (the App is not on this repository) or
    `not_gated` (write asked, and the default branch is not behind the land ruleset)."""

    def __init__(self, message: str, status: int, reason: str):
        super().__init__(message, status)
        self.reason = reason


def _expiry(text: str) -> float:
    return datetime.datetime.fromisoformat(text.replace("Z", "+00:00")).timestamp()


class Bot:
    """The App bot's hands on one repository. One instance per CLI process."""

    def __init__(self, repo: model.Repo, gateway: Optional[types.ModuleType] = None, clock=time.time):
        self.repo = repo
        self._gateway = gateway
        self._clock = clock
        self._tokens: dict[str, tuple[str, float]] = {}
        self._login: Optional[str] = None

    def _client(self) -> types.ModuleType:
        if self._gateway is None:
            self._gateway = siblings.gateway()
        return self._gateway

    def _token(self, access: Access) -> str:
        """POST MINT_PATH {"repo": "<owner>/<name>", "access": access} through the gateway client, reused from memory
        until 5 minutes before it expires."""
        held = self._tokens.get(access)
        if held and held[1] - REUSE_MARGIN_S > self._clock():
            return held[0]
        client = self._client()
        try:
            answer = client.call("POST", MINT_PATH, {"repo": self.repo.slug, "access": access}, run=None, timeout=TIMEOUT_S, attempts=2)
        except client.GatewayError as e:
            reason = (e.body or {}).get("error")
            if reason in REFUSED:
                raise NotGated(str(e), e.status, reason) from None
            if reason == "not_found":
                raise GitHubError("the connected skills gateway has no GitHub token route yet; deploy the gateway from this "
                                  "skills version", e.status) from None
            raise GitHubError(str(e), e.status, transient=e.status is None or e.status >= 500) from None
        token, expires, bot = (answer or {}).get("token"), (answer or {}).get("expires_at"), (answer or {}).get("bot")
        if not (isinstance(token, str) and isinstance(expires, str) and isinstance(bot, str)):
            raise GitHubError("the gateway's token answer lacks token, expires_at, or bot")
        self._tokens[access] = (token, _expiry(expires))
        self._login = bot
        return token

    @property
    def login(self) -> str:
        """The bot's login, `<app slug>[bot]`, from the mint answer."""
        if self._login is None:
            self._token("read")
        return self._login
