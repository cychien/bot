"""`setup --as-app`: setup from a bot's Sprite, where the owner has no `gh` login.

The owner typed `/land-setup <owner>/<name>` in the chat client, which lets this machine, for an hour, take one setup
token from the gateway for that repository while it has no gate, and have the gateway store a provider's deploy
credentials as its secrets. Setup then runs exactly as it does with the owner's login, with the token as `GH_TOKEN`.
"""
from __future__ import annotations

import dataclasses
import os
import subprocess
import types
from typing import Callable, Optional

from . import github, model, siblings

SETUP_PATH = "/v1/github/setup-token"
SECRETS_PATH = "/v1/github/deploy-secrets"
PROVIDERS = ("cloudflare",)


class AppSetupError(Exception):
    pass


def _ask(path: str, body: dict, gateway: Optional[types.ModuleType]) -> dict:
    client = gateway or siblings.gateway()
    try:
        answer = client.call("POST", path, body, run=None, timeout=60, attempts=1)
    except client.GatewayError as e:
        raise AppSetupError(((e.body or {}).get("message")) or str(e)) from None
    return answer if isinstance(answer, dict) else {}


@dataclasses.dataclass(frozen=True)
class Granted:
    token: str
    relay: Optional[str]  # the land relay's URL, for this Sprite's runner; None when the gateway names none


def token(repo: model.Repo, gateway: Optional[types.ModuleType] = None) -> Granted:
    answer = _ask(SETUP_PATH, {"repo": repo.slug}, gateway)
    found, relay = answer.get("token"), answer.get("relay")
    if not isinstance(found, str) or not found:
        raise AppSetupError("the gateway's setup answer has no token")
    return Granted(found, relay if isinstance(relay, str) and relay else None)


def deploy_secrets(repo: model.Repo, provider: str, gateway: Optional[types.ModuleType] = None) -> list[str]:
    answer = _ask(SECRETS_PATH, {"repo": repo.slug, "provider": provider}, gateway)
    names = answer.get("set")
    return [n for n in names if isinstance(n, str)] if isinstance(names, list) else []


def gh_runner(setup_token: str, run: Callable = subprocess.run) -> Callable:
    """`subprocess.run` for `setup.Gh`, with the setup token as the `gh` login."""
    def runner(args, **kwargs):
        return run(args, env={**os.environ, "GH_TOKEN": setup_token, "GH_PROMPT_DISABLED": "1"}, **kwargs)
    return runner


def _git(root: str, *args: str, env: Optional[dict] = None, run: Callable = subprocess.run) -> subprocess.CompletedProcess:
    return run(["git", *args], cwd=root, capture_output=True, text=True, env=env, timeout=github.PUSH_TIMEOUT_S)


def publish(root: str, branch: str, setup_token: str, run: Callable = subprocess.run) -> Optional[str]:
    """Push the checkout's commits on top of origin's `branch` (the CI and deploy workflows the agent wrote) as a
    fast-forward, before the gate exists; the commit pushed, or None when there is nothing to push."""
    env = github.push_env(setup_token)
    if _git(root, "fetch", "--quiet", "origin", branch, env=env, run=run).returncode != 0:
        raise AppSetupError(f"could not fetch origin/{branch}")
    head = _git(root, "rev-parse", "HEAD", run=run).stdout.strip()
    remote = _git(root, "rev-parse", f"refs/remotes/origin/{branch}", run=run).stdout.strip()
    if not head or head == remote:
        return None
    if _git(root, "merge-base", "--is-ancestor", remote, head, run=run).returncode != 0:
        raise AppSetupError(f"HEAD is not a fast-forward of origin/{branch}: rebase the commits onto it and run setup again")
    pushed = _git(root, "push", "--quiet", "origin", f"{head}:refs/heads/{branch}", env=env, run=run)
    if pushed.returncode != 0:
        raise AppSetupError(f"pushing {head[:12]} to {branch} failed: {pushed.stderr.strip()[:300]}".replace(setup_token, "<token>"))
    return head
