"""Take a closed pull request's preview down, under the same per-PR concurrency group as its deploys."""
from __future__ import annotations

from typing import Callable

import conventions
from contracts import Repository
from fly import Fly
from github_api import GitHub

ATTEMPTS = 3


def destroy(gh: GitHub, fly: Fly, repository: Repository, number: int) -> bool:
    """True once no app of the pull request is left, False while it is open. Only a closed pull request's apps, named
    from the trusted repository name and its number, are touched, never the shared image app; an app already gone
    counts as gone, and the list is read again for an app a cancelled deploy created late. Raises when one stays."""
    if gh.ok("GET", f"pulls/{number}").get("state") != "closed":
        return False
    for _ in range(ATTEMPTS):
        left = sorted(app for app in fly.apps(repository.fly_org) if repository.owner_of(app) == number)
        if not left:
            return True
        for app in left:
            fly.destroy(app)
    left = sorted(app for app in fly.apps(repository.fly_org) if repository.owner_of(app) == number)
    if left:
        raise RuntimeError(f"Fly still lists {', '.join(left)} after {ATTEMPTS} destroys")
    return True


def sweep(gh: GitHub, fly: Fly, repository: Repository, dispatch: Callable[[int], None]) -> tuple[int, ...]:
    """Each pull request whose preview app outlived its close, dispatched to the destroy job: the daily backstop for a
    lost close event or a failed destroy. A pull request that is open, or whose state cannot be read, is left alone."""
    numbers = sorted({n for app in fly.apps(repository.fly_org) if (n := repository.owner_of(app)) is not None})
    closed = []
    for number in numbers:
        status, data = gh.call("GET", f"pulls/{number}")
        if status == 200 and isinstance(data, dict) and data.get("state") == "closed":
            dispatch(number)
            closed.append(number)
    return tuple(closed)


def dispatcher(gh: GitHub, default_branch: str) -> Callable[[int], None]:
    workflow = conventions.WORKFLOW_PATH.rsplit("/", 1)[1]

    def dispatch(number: int) -> None:
        gh.ok("POST", f"actions/workflows/{workflow}/dispatches", {"ref": default_branch, "inputs": {"pull_request": str(number)}},
              expect=(204,))
    return dispatch
