"""The agents skit installs for, where each reads user-level skills, and how to tell it is on this machine.

Codex, Cursor, and Gemini CLI all read `~/.agents/skills`, so that folder is the one store of installed skills. Claude Code
reads only `~/.claude/skills`, which gets a link per skill into the store."""
import pathlib
import shutil
from dataclasses import dataclass


def home():
    return pathlib.Path.home()


def store():
    return home() / ".agents" / "skills"


@dataclass(frozen=True)
class Agent:
    name: str
    binaries: tuple
    config_dir: str
    skills_dir: str = None

    def config(self):
        return home() / self.config_dir

    def own_skills(self):
        """The folder this agent reads instead of the store, or None when it reads the store."""
        return home() / self.skills_dir if self.skills_dir else None

    def present(self):
        return self.config().is_dir() or any(shutil.which(b) for b in self.binaries)


AGENTS = {
    "claude": Agent("claude", ("claude",), ".claude", ".claude/skills"),
    "codex": Agent("codex", ("codex",), ".codex"),
    "cursor": Agent("cursor", ("cursor-agent", "cursor"), ".cursor"),
    "gemini": Agent("gemini", ("gemini",), ".gemini"),
}


def detected():
    return [name for name, agent in AGENTS.items() if agent.present()]


def linked_dirs(names):
    """The skill folders, other than the store, that need a link per installed skill for these agents."""
    return [AGENTS[n].own_skills() for n in names if AGENTS[n].own_skills()]
