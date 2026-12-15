import type { ProcessStep } from "../../src/clientwire";

export type Tool = Extract<ProcessStep, { kind: "tool" }>;

/** A process as it reads: the bot's words, and each run of tool calls between them as one group. */
export type Part = { kind: "text"; text: string } | { kind: "tools"; tools: Tool[] };

export function parts(steps: readonly ProcessStep[]): Part[] {
  const out: Part[] = [];
  for (const step of steps) {
    const last = out.at(-1);
    if (step.kind === "text") out.push({ kind: "text", text: step.text });
    else if (last?.kind === "tools") last.tools.push(step);
    else out.push({ kind: "tools", tools: [step] });
  }
  return out;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** What a group of tool calls did, the way Claude Code says it: "Ran 2 shell commands · Read 1 file". */
export function phrase(tools: readonly Tool[]): string {
  const counts = new Map<string, number>();
  const skills: string[] = [];
  for (const t of tools) {
    if (t.name === "Skill") {
      if (t.summary && !skills.includes(t.summary)) skills.push(t.summary);
      continue;
    }
    const key = verbKey(t.name);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const said = [...counts].map(([key, n]) => say(key, n));
  if (skills.length) said.unshift(`Used ${skills.join(", ")}`);
  else if (tools.some((t) => t.name === "Skill")) said.unshift("Used a skill");
  return said.join(" · ");
}

function verbKey(name: string): string {
  if (name === "Edit" || name === "MultiEdit" || name === "NotebookEdit") return "Edit";
  if (name === "Grep" || name === "Glob") return "Search";
  if (name === "Task" || name === "Agent") return "Agent";
  return name;
}

function say(key: string, n: number): string {
  switch (key) {
    case "Bash":
      return `Ran ${plural(n, "shell command")}`;
    case "Read":
      return `Read ${plural(n, "file")}`;
    case "Write":
      return `Wrote ${plural(n, "file")}`;
    case "Edit":
      return `Edited ${plural(n, "file")}`;
    case "Search":
      return `Searched for ${plural(n, "pattern")}`;
    case "WebFetch":
      return `Fetched ${plural(n, "page")}`;
    case "WebSearch":
      return `Searched the web${n === 1 ? "" : ` ${n} times`}`;
    case "Agent":
      return `Ran ${plural(n, "agent")}`;
    case "TodoWrite":
    case "TaskCreate":
    case "TaskUpdate":
      return "Updated the task list";
    case "chat.ask_user":
      return n === 1 ? "Asked you a question" : `Asked you ${n} questions`;
    case "chat.notify_user":
      return n === 1 ? "Notified you" : `Notified you ${n} times`;
    default:
      return n === 1 ? `Used ${key}` : `Used ${key} ${n} times`;
  }
}

/** The tool call still running in a live turn: the group's last call, with no result yet. */
export function running(tools: readonly Tool[]): Tool | null {
  const last = tools.at(-1);
  return last && last.failed === null ? last : null;
}
