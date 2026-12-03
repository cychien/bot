"""The repositories the user merges by hand: every one without land's gate, and the ones on `merge_by_hand` in
`~/.agents/land/config.json`, which stay by hand even when they have the gate.

    "merge_by_hand": ["acme/*", {"repo": "acme-labs/site", "reviewers": ["alice"]}]

Each entry is an `owner/name` glob (`*`, `?`, `[...]` within one part, case-insensitive), alone or with the logins land
asks to review. A listed repository is `RepoMode.BY_HAND` whatever its own `.github/land.json` says: land pushes and
opens its pull requests as the user, tends them, and never arms a merge. A list it cannot read is an error, never an
empty list, because reading it wrong would hand a repository the user excluded to auto-merge.
"""
from __future__ import annotations

import dataclasses
import fnmatch
import json
from typing import Optional

from . import model, paths

KEY = "merge_by_hand"
UNGATED = model.RepoConfig(model.RepoMode.BY_HAND)


@dataclasses.dataclass(frozen=True)
class Entry:
    owner: str
    name: str
    reviewers: tuple[str, ...] = ()

    def matches(self, repo: model.Repo) -> bool:
        return (fnmatch.fnmatchcase(repo.owner.lower(), self.owner.lower())
                and fnmatch.fnmatchcase(repo.name.lower(), self.name.lower()))


def entries() -> tuple[Entry, ...]:
    try:
        text = paths.config().read_text()
    except FileNotFoundError:
        return ()
    except OSError as e:
        raise model.ConfigError(f"{paths.config()}: {e}") from None
    try:
        data = json.loads(text)
    except ValueError as e:
        raise model.ConfigError(f"{paths.config()} is not JSON ({e}), so land cannot tell which repositories merge by hand") from None
    listed = data.get(KEY, []) if isinstance(data, dict) else None
    if not isinstance(listed, list):
        raise model.ConfigError(f"{paths.config()}: {KEY} must be a list")
    return tuple(_entry(item) for item in listed)


def _entry(item: object) -> Entry:
    glob, reviewers = (item, []) if isinstance(item, str) else \
        (item.get("repo"), item.get("reviewers", [])) if isinstance(item, dict) and set(item) <= {"repo", "reviewers"} else (None, None)
    owner, sep, name = glob.partition("/") if isinstance(glob, str) else ("", "", "")
    if not (sep and owner and name and "/" not in name):
        raise model.ConfigError(f"{paths.config()}: {KEY} entry {json.dumps(item)} is not an owner/name glob, "
                                'or {"repo": "<owner/name glob>", "reviewers": ["<login>"]}')
    if not (isinstance(reviewers, list) and all(isinstance(r, str) and r.strip() for r in reviewers)):
        raise model.ConfigError(f"{paths.config()}: {KEY} entry {json.dumps(item)}: reviewers must be a list of logins")
    return Entry(owner, name, tuple(r.strip() for r in reviewers))


def config(repo: Optional[model.Repo]) -> Optional[model.RepoConfig]:
    """The by-hand config of `repo` when an entry lists it, the first such entry's reviewers; else None."""
    if repo is None:
        return None
    found = next((e for e in entries() if e.matches(repo)), None)
    return model.RepoConfig(model.RepoMode.BY_HAND, reviewers=found.reviewers) if found else None
