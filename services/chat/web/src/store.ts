import { type AttachmentRef, type BotView, type Catalogs, type Command, type LibrarySync, type MessageView, type ModelOption, type ProcessStep, type ServerFrame, type TabView, type TurnView, fold } from "../../src/clientwire";

/** A message this device sent that the Desk has not confirmed yet. */
export interface Pending {
  clientId: string;
  bot: string;
  tab: string;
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
  /** The seq of each scope's last `info` event: a panel showing that scope reloads when it moves. */
  infoSeq: Record<string, number>;
  seq: number | null;
  bots: BotView[];
  /** Every bot's tabs, closed ones included, in the order they opened. */
  tabs: TabView[];
  /** Each tab's loaded messages, by tab id. */
  messages: Record<string, MessageView[]>;
  live: Record<string, Live>;
  pending: Pending[];
  /** Tabs whose oldest message is loaded, so scrolling up asks for nothing more. */
  complete: Record<string, boolean>;
  /** Each bot's slash commands, as its Sprite last said them. */
  commands: Record<string, Command[]>;
  /** The models the owner can pick for each bot, as Claude Code on its Sprite last listed them. */
  models: Record<string, ModelOption[]>;
  /** The models each of a bot's agents offers, by bot. */
  catalogs: Record<string, Catalogs>;
  /** The newest message id this device showed in each tab; a later one from the bot is unread. */
  seen: Record<string, number>;
  /** Which bots hold the library the owner saved last, as the Desk last said. */
  library: LibrarySync | null;
}

export const EMPTY: State = { seq: null, bots: [], tabs: [], messages: {}, live: {}, pending: [], complete: {}, commands: {}, models: {}, catalogs: {}, seen: {}, library: null, infoSeq: {} };

export function cacheChanged(previous: State | null, state: State): boolean {
  if (!previous) return true;
  return (Object.keys(state) as (keyof State)[]).some((key) => key !== "live" && state[key] !== previous[key]);
}

export type Action =
  | { kind: "frame"; frame: ServerFrame }
  | { kind: "pending"; pending: Pending }
  | { kind: "older"; tab: string; messages: MessageView[]; complete: boolean }
  | { kind: "seen"; tab: string }
  | { kind: "tab"; tab: TabView }
  | { kind: "bot"; bot: BotView }
  | { kind: "restore"; state: State };

function merge(list: MessageView[], add: MessageView[]): MessageView[] {
  const byId = new Map(list.map((m) => [m.id, m]));
  for (const m of add) byId.set(m.id, m);
  return [...byId.values()].sort((a, b) => a.id - b.id);
}

function withMessage(state: State, message: MessageView): State {
  const card = message.card?.id;
  const kept = (state.messages[message.tab] ?? []).filter((m) => !card || m.card?.id !== card || m.id === message.id);
  const messages = { ...state.messages, [message.tab]: merge(kept, [message]) };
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

function withTab(state: State, tab: TabView): State {
  const tabs = state.tabs.some((t) => t.id === tab.id) ? state.tabs.map((t) => (t.id === tab.id ? tab : t)) : [...state.tabs, tab];
  return { ...state, tabs };
}

function without(state: State, id: string): State {
  const gone = new Set(state.tabs.filter((t) => t.bot === id).map((t) => t.id));
  const keep = <T,>(record: Record<string, T>) => Object.fromEntries(Object.entries(record).filter(([tab]) => !gone.has(tab)));
  const live = Object.fromEntries(Object.entries(state.live).filter(([, l]) => l.turn.bot !== id));
  return {
    ...state,
    bots: state.bots.filter((b) => b.id !== id),
    tabs: state.tabs.filter((t) => t.bot !== id),
    messages: keep(state.messages),
    complete: keep(state.complete),
    seen: keep(state.seen),
    live,
    pending: state.pending.filter((p) => p.bot !== id),
  };
}

export function reduce(state: State, action: Action): State {
  switch (action.kind) {
    case "restore":
      // A state saved before tabs keys its messages by bot, and one before catalogs lacks what only a snapshot carries:
      // the snapshot replaces it. Turns still going stay, since the catch-up after `seq` carries each later change to
      // them; their draft does not, as deltas are never logged.
      if (!Array.isArray(action.state.tabs) || action.state.catalogs === undefined) return state;
      return {
        ...action.state,
        models: action.state.models ?? {},
        library: null,
        infoSeq: {},
        bots: action.state.bots.map((b) => ({ ...b, model: b.model ?? null, efforts: b.efforts ?? {} })),
        tabs: action.state.tabs.map((t) => ({ ...t, model: t.model ?? null, effort: t.effort ?? null, harness: t.harness ?? "claude" })),
        live: Object.fromEntries(Object.entries(action.state.live ?? {}).map(([id, live]) => [id, { ...live, draft: "" }])),
        pending: action.state.pending.map((p) => ({ ...p, failed: p.failed ?? "Not sent: the app closed first." })),
      };
    case "pending":
      return { ...state, pending: [...state.pending.filter((p) => p.clientId !== action.pending.clientId), action.pending] };
    case "older":
      return {
        ...state,
        messages: { ...state.messages, [action.tab]: merge(state.messages[action.tab] ?? [], action.messages) },
        complete: { ...state.complete, [action.tab]: action.complete },
      };
    case "tab":
      return withTab(state, action.tab);
    case "bot":
      return withBot(state, action.bot);
    case "seen": {
      const last = state.messages[action.tab]?.at(-1)?.id ?? 0;
      return last > (state.seen[action.tab] ?? 0) ? { ...state, seen: { ...state.seen, [action.tab]: last } } : state;
    }
    case "frame":
      return frame(state, action.frame);
  }
}

function frame(state: State, f: ServerFrame): State {
  switch (f.t) {
    case "snapshot": {
      const messages: Record<string, MessageView[]> = {};
      for (const m of f.messages) (messages[m.tab] ??= []).push(m);
      let next: State = { ...state, seq: f.seq, bots: f.bots, tabs: f.tabs, messages, live: {}, complete: {}, commands: f.commands ?? {}, models: f.models ?? {}, catalogs: f.catalogs ?? {} };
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
      if (f.kind === "models") return { ...next, models: { ...next.models, [f.bot]: f.models } };
      if (f.kind === "catalog") return { ...next, catalogs: { ...next.catalogs, [f.bot]: { ...next.catalogs[f.bot], [f.harness]: f.models } } };
      if (f.kind === "tab") return withTab(next, f.tab);
      if (f.kind === "info") return { ...next, infoSeq: { ...next.infoSeq, [f.bot]: f.seq } };
      if (f.kind === "bot") return withBot(next, f.bot);
      return next;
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
    case "library":
      return { ...state, library: f.sync };
    case "refused":
      return { ...state, pending: state.pending.map((p) => (p.clientId === f.clientId ? { ...p, failed: f.reason } : p)) };
    default:
      return state;
  }
}

/** The tab's turn that is running or waiting, newest first. */
export function liveTurn(state: State, tab: string): Live | null {
  return Object.values(state.live).filter((l) => l.turn.tab === tab).sort((a, b) => (a.turn.id < b.turn.id ? 1 : -1))[0] ?? null;
}

export function mainTabOf(bot: string): string {
  return `main:${bot}`;
}

/** A bot's open tabs, Main first, then in the order they opened. */
export function openTabs(state: State, bot: string): TabView[] {
  return state.tabs.filter((t) => t.bot === bot && t.closedAt === null).sort((a, b) => Number(b.main) - Number(a.main));
}

/** A bot's closed tabs, the last closed first. */
export function closedTabs(state: State, bot: string): TabView[] {
  return state.tabs.filter((t) => t.bot === bot && t.closedAt !== null).sort((a, b) => b.closedAt! - a.closedAt!);
}

/** What a tab's mark in the tab bar says: the bot asks something, it works, it waits for a slot, or it said something
 * the owner has not seen. */
export type Mark = "question" | "running" | "queued" | "unread" | null;

export function markOf(state: State, tab: TabView): Mark {
  const messages = state.messages[tab.id] ?? [];
  if (messages.some((m) => m.card?.ability === "bucky" && m.card.card === "question" && m.card.state === "open")) return "question";
  if (tab.running) return "running";
  if (tab.queued) return "queued";
  const last = messages.filter((m) => m.role !== "owner").at(-1);
  return last && last.id > (state.seen[tab.id] ?? 0) ? "unread" : null;
}

/** How many of a bot's tabs run now. */
export function runningCount(state: State, bot: string): number {
  return state.tabs.filter((t) => t.bot === bot && t.running).length;
}

/** Whether a tab holds a conversation: anything but the Desk's notes, such as "X is ready.". */
export function conversationStarted(messages: readonly MessageView[]): boolean {
  return messages.some((m) => m.role !== "note");
}
