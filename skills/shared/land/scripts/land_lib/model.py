"""Land's domain types. Everything else in land_lib is a function over these.

`RepoConfig` is the repo's opt-in, committed at `.github/land.json` on the default branch. `land/policy` reads it on the
base branch and the CLI reads it at `origin/<default>`, so a PR never changes the rules it is judged by. Its wire format
is checked by `policy.config_problems`, the one validator the workflow and the CLI share.
"""
from __future__ import annotations

import dataclasses
import enum
import json
from typing import Optional

from .policy import (  # noqa: F401  the policy file owns these names: it is pasted into the workflow and cannot import us
    CHECK_NAME,
    CONFIG_PATH,
    CONFIG_VERSION,
    GATE_PATHS,
    LABEL_DO_NOT_MERGE,
    LABEL_NO_REVIEW,
    LABEL_PARKED,
    REFRESH_PATH,
    WORKFLOW_PATH,
    WORKFLOW_PATHS,
    config_problems,
)

DEFAULT_PREVIEW_TIMEOUT_S = 600


@dataclasses.dataclass(frozen=True)
class Repo:
    owner: str
    name: str

    @property
    def slug(self) -> str:
        return f"{self.owner}/{self.name}"

    @classmethod
    def parse(cls, text: str) -> "Repo":
        owner, sep, name = text.strip().partition("/")
        if not (sep and owner and name and "/" not in name):
            raise ValueError(f"not an owner/name repository: {text!r}")
        return cls(owner, name)


class RepoMode(enum.Enum):
    """How finished work reaches the default branch in this repo."""

    GATED = "gated"              # ran setup: bot PR, server gate, auto-merge
    LOCAL_MERGE = "local-merge"  # this skills repo's own rule: fast-forward the default branch locally, no PR


class ConfigError(ValueError):
    pass


@dataclasses.dataclass(frozen=True)
class RepoConfig:
    """`.github/land.json`, version 1. Globs are repo-relative POSIX paths where `*` stays in one folder and `**`
    crosses folders (`policy.matches`)."""

    mode: RepoMode
    design: tuple[str, ...] = ()
    content: tuple[str, ...] = ()
    checks: tuple[str, ...] = ()
    reviewers: tuple[str, ...] = ()
    preview: Optional[str] = None
    preview_timeout_s: int = DEFAULT_PREVIEW_TIMEOUT_S

    @property
    def gated(self) -> bool:
        return self.mode is RepoMode.GATED

    @classmethod
    def from_text(cls, text: str) -> "RepoConfig":
        try:
            data = json.loads(text)
        except ValueError as e:
            raise ConfigError(f"{CONFIG_PATH} is not JSON: {e}") from None
        problems = config_problems(data)
        if problems:
            raise ConfigError(f"{CONFIG_PATH}: {'; '.join(problems)}")
        return cls(mode=RepoMode(data["mode"]), design=tuple(data.get("design", [])), content=tuple(data.get("content", [])),
                   checks=tuple(data.get("checks", [])), reviewers=tuple(data.get("reviewers", [])), preview=data.get("preview"),
                   preview_timeout_s=data.get("preview_timeout_s", DEFAULT_PREVIEW_TIMEOUT_S))

    def to_text(self) -> str:
        data = {"version": CONFIG_VERSION, "mode": self.mode.value, "design": list(self.design), "content": list(self.content),
                "checks": list(self.checks), "reviewers": list(self.reviewers), "preview": self.preview}
        if self.preview_timeout_s != DEFAULT_PREVIEW_TIMEOUT_S:
            data["preview_timeout_s"] = self.preview_timeout_s
        return json.dumps(data, indent=2, ensure_ascii=False) + "\n"
