// The client's WebSocket protocol, JSON both ways. The PWA (web/) imports these types, so a frame changed here fails
// the other side's typecheck.
import type { BotState, TurnState } from "./model";
import { ATTACHMENTS_PER_MESSAGE, ATTACHMENT_MAX_BYTES, type AttachmentRef, type Command, type Outcome, type Step, attachmentRefs } from "./wire";

export type { AttachmentRef, BotState, Command, Outcome, Step, TurnState };
export { ATTACHMENTS_PER_MESSAGE, ATTACHMENT_MAX_BYTES };

/** Why these files cannot go with one message, said before any is uploaded, or null when they can. */
export function attachmentProblem(files: { name: string; size: number }[]): string | null {
  if (files.length > ATTACHMENTS_PER_MESSAGE) return `A message holds at most ${ATTACHMENTS_PER_MESSAGE} files.`;
  const big = files.find((f) => f.size > ATTACHMENT_MAX_BYTES);
  return big ? `${big.name} is over 25 MB.` : null;
}

export interface BotView {
  id: string;
  name: string;
  /** Its box holds a link to the Desk now; otherwise a message rings its doorbell first. */
  online: boolean;
  state: BotState;
  /** What the owner made it for; null for a project registered outside the client, which the client cannot delete. */
  job: string | null;
}

export type Role = "owner" | "bot" | "divider" | "note" | "card";

/** Something waiting on the owner in a bot's chat: a paid call (`ticket`) or a run's budget (`grant`) to decide, a pull
 * request held for review, or the bot's question with its `options` (any number of them when `multi`), answered by the
 * owner's next message. `outcome` says how it ended once `state` is no longer open. */
export interface CardView {
  id: string;
  kind: "ticket" | "grant" | "review" | "question";
  options?: string[];
  multi?: boolean;
  title: string;
  detail: string;
  state: "open" | "approved" | "declined" | "closed";
  outcome: string | null;
  links: { label: string; url: string }[];
}

/** A turn's process as a device draws it: the bot's words between tool calls, and each tool call with whether it
 * failed (null while it runs). Inputs and outputs load on demand, from the turn's transcript. */
export type ProcessStep = { kind: "text"; text: string } | { kind: "tool"; id: string | null; name: string; summary: string; failed: boolean | null };

/** A finished turn's process: its last PROCESS_SHOWN steps, and how many came before them. */
export interface Process {
  steps: ProcessStep[];
  omitted: number;
}

export const PROCESS_SHOWN = 100;

/** A step of a turn's transcript: a process step with the tool call's input and output. */
export type TranscriptStep =
  | { kind: "text"; text: string }
  | { kind: "tool"; id: string | null; name: string; summary: string; failed: boolean | null; detail: string | null; output: string | null };

/** `steps` as the box sent them, folded into a transcript: each result joins its tool call. */
export function transcript(steps: readonly Step[]): TranscriptStep[] {
  const out: TranscriptStep[] = [];
  const tools = new Map<string, Extract<TranscriptStep, { kind: "tool" }>>();
  for (const s of steps) {
    if (s.kind === "text") out.push({ kind: "text", text: s.text });
    else if (s.kind === "tool") {
      const tool = { kind: "tool" as const, id: s.id ?? null, name: s.name, summary: s.summary, failed: null, detail: s.detail ?? null, output: null };
      if (s.id) tools.set(s.id, tool);
      out.push(tool);
    } else {
      const tool = tools.get(s.id);
      if (tool) Object.assign(tool, { failed: s.failed, output: s.text });
    }
  }
  return out;
}

/** `process` with `arrived` folded in, inputs and outputs left out. */
export function fold(process: readonly ProcessStep[], arrived: readonly Step[]): ProcessStep[] {
  const out = [...process];
  for (const s of arrived) {
    if (s.kind === "text") out.push({ kind: "text", text: s.text });
    else if (s.kind === "tool") out.push({ kind: "tool", id: s.id ?? null, name: s.name, summary: s.summary, failed: null });
    else {
      const at = out.findLastIndex((p) => p.kind === "tool" && p.id === s.id);
      if (at >= 0) out[at] = { ...(out[at] as Extract<ProcessStep, { kind: "tool" }>), failed: s.failed };
    }
  }
  return out;
}

/** A step as a device is sent it live: no tool input, no output text. */
export function light(step: Step): Step {
  if (step.kind === "tool") return { kind: "tool", name: step.name, summary: step.summary, ...(step.id === undefined ? {} : { id: step.id }) };
  if (step.kind === "result") return { ...step, text: "" };
  return step;
}

/** One line of a bot's chat. `turn` ties an owner message to the turn it started and a bot message to the turn it ends. */
export interface MessageView {
  id: number;
  bot: string;
  role: Role;
  text: string;
  turn: string | null;
  /** A bot message's outcome; null for every other role. */
  outcome: Outcome | null;
  /** The owner's own id for a message they sent, so the sending device matches it to its pending copy. */
  clientId: string | null;
  attachments: AttachmentRef[];
  card: CardView | null;
  /** How a bot message's turn got to its reply; null for every other role, and for turns from before transcripts. */
  process: Process | null;
  at: number;
}

/** A turn that has not finished, as a device joining mid-turn needs it. */
export interface TurnView {
  id: string;
  bot: string;
  state: TurnState;
  steps: ProcessStep[];
}

export type EventBody =
  | { kind: "message"; message: MessageView }
  | { kind: "turn"; turn: TurnView }
  | { kind: "bot"; bot: BotView }
  /** The slash commands the owner can type to a bot. */
  | { kind: "commands"; bot: string; commands: Command[] }
  | { kind: "gone"; id: string };

export type ClientFrame =
  | { t: "hello"; since: number | null }
  /** The bot this device shows while it is in front of the owner, or null when it shows none or is hidden: a bot a
   * device focuses gets no push. */
  | { t: "focus"; bot: string | null }
  | { t: "send"; bot: string; clientId: string; text: string; attachments: AttachmentRef[] }
  | { t: "stop"; bot: string }
  | { t: "fresh"; bot: string }
  | { t: "make"; clientId: string; name: string; job: string }
  | { t: "retry"; bot: string }
  | { t: "delete"; bot: string };

export type ServerFrame =
  /** Everything a device needs to draw: the bots, each bot's latest messages, and turns still running. */
  | { t: "snapshot"; seq: number; bots: BotView[]; messages: MessageView[]; turns: TurnView[]; commands: Record<string, Command[]> }
  /** One durable change, in order. A device keeps the last `seq` and says it in its next hello. */
  | ({ t: "event"; seq: number } & EventBody)
  /** The hello's catch-up is done: every event up to `seq` was sent. */
  | { t: "ready"; seq: number }
  /** The owner's message is stored; the device swaps its pending copy for `message`. */
  | { t: "sent"; clientId: string; message: MessageView }
  /** The bot a `make` asked for is being set up; the device opens its chat. */
  | { t: "made"; clientId: string; bot: BotView }
  /** Not durable: the steps a running turn took since the last, `light`, which a device folds into its process. A device
   * that missed one gets the turn's process with its finished message. */
  | { t: "step"; turn: string; bot: string; steps: Step[] }
  | { t: "delta"; turn: string; bot: string; text: string }
  /** The Desk could not take this frame (an unknown bot, an empty message). */
  | { t: "refused"; clientId: string | null; reason: string };

export const MESSAGE_LIMIT = 16_000;
export const BOT_NAME_LIMIT = 40;
export const BOT_JOB_LIMIT = 4_000;
/** How many of a bot's messages a snapshot carries; older ones load on scroll. */
export const SNAPSHOT_MESSAGES = 50;

function text(value: unknown, max: number): string | null {
  return typeof value === "string" && value.length <= max ? value : null;
}

export function parseClientFrame(data: string): ClientFrame | null {
  let f: unknown;
  try {
    f = JSON.parse(data);
  } catch {
    return null;
  }
  if (!f || typeof f !== "object") return null;
  const frame = f as Record<string, unknown>;
  const bot = text(frame.bot, 64);
  switch (frame.t) {
    case "hello":
      return { t: "hello", since: typeof frame.since === "number" && Number.isSafeInteger(frame.since) ? frame.since : null };
    case "focus":
      return frame.bot === null ? { t: "focus", bot: null } : typeof frame.bot === "string" && frame.bot.length <= 64 ? { t: "focus", bot: frame.bot } : null;
    case "send": {
      const clientId = text(frame.clientId, 64);
      const body = text(frame.text, MESSAGE_LIMIT);
      const attachments = frame.attachments === undefined ? [] : attachmentRefs(frame.attachments);
      return bot && clientId && body !== null && attachments ? { t: "send", bot, clientId, text: body, attachments } : null;
    }
    case "stop":
      return bot ? { t: "stop", bot } : null;
    case "fresh":
      return bot ? { t: "fresh", bot } : null;
    case "make": {
      const clientId = text(frame.clientId, 64);
      const name = text(frame.name, BOT_NAME_LIMIT);
      const job = text(frame.job, BOT_JOB_LIMIT);
      return clientId && name !== null && job !== null ? { t: "make", clientId, name, job } : null;
    }
    case "retry":
      return bot ? { t: "retry", bot } : null;
    case "delete":
      return bot ? { t: "delete", bot } : null;
    default:
      return null;
  }
}
