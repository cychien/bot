import { isMark, type Process, type ProcessStep, type TranscriptStep } from "../../src/clientwire";

export type Tool = Extract<ProcessStep, { kind: "tool" }>;
export type WorkStep = Extract<ProcessStep, { kind: "text" }> | Tool;
/** `Process` with its words read back from the reply. */
export type Work = Omit<Process, "steps"> & { steps: WorkStep[] };

/** A process as it reads: the bot's words, and each run of tool calls between them as one group. */
export type Part = { kind: "text"; text: string } | { kind: "tools"; tools: Tool[] };

/** A turn's work as its details list it: its tool calls, and what the bot said until the last of them. */
export function workSteps(steps: readonly ProcessStep[], reply: string): WorkStep[] {
  return steps.slice(0, steps.findLastIndex((step) => step.kind === "tool") + 1)
    .flatMap((step): WorkStep[] => (step.kind === "said" ? [{ kind: "text", text: reply.slice(step.from, step.to) }] : isMark(step) ? [] : [step]));
}

export function parts(steps: readonly WorkStep[]): Part[] {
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

const TARGETS = new Map([
  ["Edit", "Edited"],
  ["Write", "Wrote"],
  ["WebFetch", "Visited"],
  ["Read", "Read"],
  ["Skill", "Used"],
]);

export function activitySummary({ steps, omitted, omittedFailures = 0 }: Work): { label: string; extra?: string; failed: number } {
  const tools = steps.filter((s) => s.kind === "tool");
  const failed = omittedFailures + tools.filter((t) => t.failed).length;
  if (omitted) return { label: plural(steps.length + omitted, "step"), failed };
  if (!tools.length) return { label: plural(steps.length, "progress update"), failed };
  for (const [key, verb] of TARGETS) {
    const matches = tools.filter((t) => t.failed === false && verbKey(t.name) === key && t.summary);
    if (!matches.length) continue;
    const targets = new Set(matches.map((t) => t.summary));
    const names = [...targets].join(" and ");
    const label = targets.size <= 2 && names.length <= 32 ? `${verb} ${names}`
      : key === "Skill" ? `Used ${plural(targets.size, "skill")}` : phrase(matches);
    const other = tools.length - matches.length;
    return { label, extra: other ? plural(other, "other action") : undefined, failed };
  }
  const description = failed ? "" : phrase(tools);
  const label = description && description.length <= 48 ? description : plural(tools.length, "tool call");
  return { label, failed };
}

export function activitySteps(process: Work, transcript: TranscriptStep[]): WorkStep[] {
  // The transcript can end with the final answer. Only restore the missing prefix.
  return [...transcript.slice(0, process.omitted), ...process.steps];
}

export function activeLabel(tool: Tool): string {
  const target = tool.summary || "a file";
  switch (verbKey(tool.name)) {
    case "Read": return `Reading ${target}`;
    case "Write": return `Writing ${target}`;
    case "Edit": return `Editing ${target}`;
    case "Search": return "Searching files";
    case "WebSearch": return "Searching the web";
    case "bucky.list_settings": return "Checking settings";
    case "bucky.change_setting": return "Updating settings";
    case "bucky.read_conversation": return "Reading earlier messages";
    case "bucky.search_context": return "Looking up saved information";
    case "chat.open_worktree": return "Opening a worktree";
    case "WebFetch": return `Reading ${tool.summary || "a page"}`;
    case "Bash": return "Running a command";
    case "Agent": return "Running an agent";
    case "Skill": return `Using ${tool.summary || "a skill"}`;
    case "context compaction": return "Compacting the conversation";
    default: return `Using ${tool.name}`;
  }
}

/** What the bot does right now, for someone who does not know its tools: null while it only thinks. */
export function doing(steps: readonly ProcessStep[]): string | null {
  const last = steps.findLast((step) => !isMark(step));
  if (last?.kind !== "tool") return null;
  switch (verbKey(last.name)) {
    case "Read":
    case "Search": return "Looking through files";
    case "Write":
    case "Edit": return "Making changes";
    case "WebSearch": return "Searching the web";
    case "WebFetch": return "Reading a web page";
    case "Agent": return "Working on several things at once";
    case "chat.open_screen": return "Using its computer";
    case "chat.attach_file": return "Preparing a file";
    case "bucky.search_context": return "Looking things up";
    case "bucky.read_conversation": return "Looking back at earlier messages";
    case "bucky.change_setting": return "Updating its settings";
    default: return "Working";
  }
}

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
    case "context compaction":
      return `Compacted the conversation${n === 1 ? "" : ` ${n} times`}`;
    case "chat.ask_user":
      return n === 1 ? "Asked you a question" : `Asked you ${n} questions`;
    case "bucky.list_settings":
      return "Checked settings";
    case "bucky.change_setting":
      return "Requested a settings change";
    case "bucky.read_conversation":
      return "Read earlier messages";
    case "bucky.search_context":
      return "Looked up saved information";
    case "chat.notify_user":
      return n === 1 ? "Notified you" : `Notified you ${n} times`;
    case "chat.open_screen":
      return "Turned on the screen";
    case "chat.attach_file":
      return `Attached ${plural(n, "file")}`;
    case "chat.open_worktree":
      return `Opened ${n === 1 ? "a worktree" : `${n} worktrees`}`;
    default:
      return n === 1 ? `Used ${key}` : `Used ${key} ${n} times`;
  }
}

/** The tool call still running in a live turn: the group's last call, with no result yet. */
export function running(steps: readonly WorkStep[]): Tool | null {
  const last = steps.at(-1);
  return last?.kind === "tool" && last.failed === null ? last : null;
}
