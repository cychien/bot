import { type AttachmentRef, type BotView, type Command, type MessageView, type ProcessStep, type ServerFrame, type TurnView, fold } from "../../src/clientwire";

/** A message this device sent that the Desk has not confirmed yet. */
export interface Pending {
  clientId: string;
  bot: string;
  text: string;
  attachments: AttachmentRef[];
  at: number;
  failed: string | null;
}

export interface Live {
  turn: TurnView;
  steps: ProcessStep[];
  draft: string;
}

export interface State {
  seq: number | null;
  bots: BotView[];
  messages: Record<string, MessageView[]>;
  live: Record<string, Live>;
  pending: Pending[];
  /** Bots whose oldest message is loaded, so scrolling up asks for nothing more. */
  complete: Record<string, boolean>;
  /** Each bot's slash commands, as its Sprite last said them. */
  commands: Record<string, Command[]>;
}

export const EMPTY: State = { seq: null, bots: [], messages: {}, live: {}, pending: [], complete: {}, commands: {} };

export type Action =
  | { kind: "frame"; frame: ServerFrame }
  | { kind: "pending"; pending: Pending }
  | { kind: "older"; bot: string; messages: MessageView[]; complete: boolean }
  | { kind: "restore"; state: State };

function merge(list: MessageView[], add: MessageView[]): MessageView[] {
  const byId = new Map(list.map((m) => [m.id, m]));
  for (const m of add) byId.set(m.id, m);
  return [...byId.values()].sort((a, b) => a.id - b.id);
}

function withMessage(state: State, message: MessageView): State {
  const card = message.card?.id;
  const kept = (state.messages[message.bot] ?? []).filter((m) => !card || m.card?.id !== card || m.id === message.id);
  const messages = { ...state.messages, [message.bot]: merge(kept, [message]) };
  const pending = message.clientId ? state.pending.filter((p) => p.clientId !== message.clientId) : state.pending;
  return { ...state, messages, pending };
}

function withTurn(state: State, turn: TurnView): State {
  const live = { ...state.live };
  if (turn.state === "finished") delete live[turn.id];
  else live[turn.id] = { turn, steps: turn.steps.length ? turn.steps : (live[turn.id]?.steps ?? []), draft: turn.state === "started" ? (live[turn.id]?.draft ?? "") : "" };
  return { ...state, live };
}

function withBot(state: State, bot: BotView): State {
  const bots = state.bots.some((b) => b.id === bot.id) ? state.bots.map((b) => (b.id === bot.id ? bot : b)) : [...state.bots, bot];
  return { ...state, bots };
}

function without(state: State, id: string): State {
  const { [id]: _messages, ...messages } = state.messages;
  const { [id]: _complete, ...complete } = state.complete;
  const live = Object.fromEntries(Object.entries(state.live).filter(([, l]) => l.turn.bot !== id));
  return { ...state, bots: state.bots.filter((b) => b.id !== id), messages, complete, live, pending: state.pending.filter((p) => p.bot !== id) };
}

export function reduce(state: State, action: Action): State {
  switch (action.kind) {
    case "restore":
      return { ...action.state, commands: action.state.commands ?? {}, live: {}, pending: action.state.pending.map((p) => ({ ...p, failed: p.failed ?? "Not sent: the app closed first." })) };
    case "pending":
      return { ...state, pending: [...state.pending.filter((p) => p.clientId !== action.pending.clientId), action.pending] };
    case "older":
      return {
        ...state,
        messages: { ...state.messages, [action.bot]: merge(state.messages[action.bot] ?? [], action.messages) },
        complete: { ...state.complete, [action.bot]: action.complete },
      };
    case "frame":
      return frame(state, action.frame);
  }
}

function frame(state: State, f: ServerFrame): State {
  switch (f.t) {
    case "snapshot": {
      const messages: Record<string, MessageView[]> = {};
      for (const m of f.messages) (messages[m.bot] ??= []).push(m);
      let next: State = { ...state, seq: f.seq, bots: f.bots, messages, live: {}, complete: {}, commands: f.commands ?? {} };
      for (const t of f.turns) next = withTurn(next, t);
      const known = new Set(f.messages.map((m) => m.clientId));
      return { ...next, pending: state.pending.filter((p) => !known.has(p.clientId)) };
    }
    case "event": {
      const next = { ...state, seq: Math.max(state.seq ?? 0, f.seq) };
      if (f.kind === "message") return withMessage(next, f.message);
      if (f.kind === "turn") return withTurn(next, f.turn);
      if (f.kind === "gone") return without(next, f.id);
      if (f.kind === "commands") return { ...next, commands: { ...next.commands, [f.bot]: f.commands } };
      if (f.kind === "tab") return next;
      return withBot(next, f.bot);
    }
    case "made":
      return withBot(state, f.bot);
    case "ready":
      return { ...state, seq: f.seq };
    case "sent":
      return withMessage(state, f.message);
    case "step": {
      const live = state.live[f.turn];
      return live ? { ...state, live: { ...state.live, [f.turn]: { ...live, steps: fold(live.steps, f.steps) } } } : state;
    }
    case "delta": {
      const live = state.live[f.turn];
      return live ? { ...state, live: { ...state.live, [f.turn]: { ...live, draft: f.text } } } : state;
    }
    case "refused":
      return { ...state, pending: state.pending.map((p) => (p.clientId === f.clientId ? { ...p, failed: f.reason } : p)) };
  }
}

/** The bot's turn that is running or waiting, newest first. */
export function liveTurn(state: State, bot: string): Live | null {
  return Object.values(state.live).filter((l) => l.turn.bot === bot).sort((a, b) => (a.turn.id < b.turn.id ? 1 : -1))[0] ?? null;
}
