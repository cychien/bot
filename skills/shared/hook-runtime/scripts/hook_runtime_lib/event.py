"""The agent-neutral hook event every rule set reads, and how rule sets' decisions merge into one."""
from dataclasses import dataclass, field

PASS = ("pass", None)
ORDER = ["deny", "refuse", "block", "allow", "retry", "context", "note"]


@dataclass
class Event:
    agent: str
    kind: str
    session: str = None
    cwd: str = None
    transcript_path: str = None
    agent_id: str = None
    prompt: str = ""
    tool: str = None
    tool_use_id: str = None
    tool_input: dict = field(default_factory=dict)
    tool_response: object = None
    last_message: str = ""
    stop_hook_active: bool = False
    waiting_on_background: bool = False
    background_tasks: list = None
    can_inject: bool = True
    stop_status: str = None
    hold: dict = None


def combine(decisions):
    """The strictest action wins, and every message for it reaches the agent."""
    acted = [d for d in decisions if d and d[0] != "pass"]
    if not acted:
        return PASS
    action = min((a for a, _ in acted), key=ORDER.index)
    messages = [m for a, m in acted if a == action and m]
    return action, "\n\n".join(messages) or None
