import { type AttachmentRef, type BotView, type Catalogs, type Command, type LibrarySync, type MessageView, type ModelOption, type ProcessStep, type ServerFrame, type TabView, type TurnView, fold } from "../../src/clientwire";
import { TEXT_LIMIT, isAnswer } from "../../src/wire";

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

/** What the running turn has told the owner so far, as its reply will read once it ends, and the steps around it. */
export function liveReply({ steps, draft }: Live) {
  const last = draft ? undefined : steps.at(-1);
  const work: ProcessStep[] = [];
  const words: string[] = [];
  for (const step of steps) {
    if (step.kind === "text" && (step === last || isAnswer(step.text))) words.push(step.text);
    else work.push(step);
  }
  if (draft) words.push(draft);
  return { steps: work, text: words.join("\n\n"), writing: !!draft || last?.kind === "text" };
}

/** A message arrives as its throttled draft and as a step the wire may clip, in either order: one of them stays, with
 * the most words. */
function settleDraft(live: Live): Live {
  const at = live.steps.findLastIndex((s) => s.kind === "text");
  const step = live.steps[at];
  if (!live.draft || step?.kind !== "text") return live;
  if (step.text.startsWith(live.draft)) return { ...live, draft: "" };
  if (step.text.length < TEXT_LIMIT || !live.draft.startsWith(step.text.slice(0, TEXT_LIMIT - 1))) return live;
  return { ...live, steps: live.steps.with(at, { ...step, text: live.draft }), draft: "" };
}

interface TabLayout {
  open: string[];
  active: string | null;
}

export interface State {
  inboxUnread: number;
  inboxSeq: number;
  /** The seq of each scope's last `info` event: a panel showing that scope reloads when it moves. */
  infoSeq: Record<string, number>;
  seq: number | null;
  bots: BotView[];
  /** Every bot's tabs, closed ones included, in the order they opened. */
  tabs: TabView[];
  layouts: Record<string, TabLayout>;
  /** Keep the latest divider so late history cannot bring an earlier conversation back. */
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

export const EMPTY: State = { seq: null, bots: [], tabs: [], layouts: {}, messages: {}, live: {}, pending: [], complete: {}, commands: {}, models: {}, catalogs: {}, seen: {}, library: null, infoSeq: {}, inboxUnread: 0, inboxSeq: 0 };

export function cacheChanges(previous: State | null, state: State) {
  return {
    chat: !previous || (Object.keys(state) as (keyof State)[]).some((key) => key !== "live" && key !== "seen" && state[key] !== previous[key]),
    seen: state.seen !== previous?.seen,
  };
}

export function mergeSeen(current: State["seen"], incoming: State["seen"]): State["seen"] {
  let next = current;
  for (const [tab, id] of Object.entries(incoming)) {
    if (id <= (current[tab] ?? 0)) continue;
    if (next === current) next = { ...current };
    next[tab] = id;
  }
  return next;
}

export type Action =
  | { kind: "frame"; frame: ServerFrame }
  | { kind: "pending"; pending: Pending }
  | { kind: "discard"; clientId: string }
  | { kind: "older"; tab: string; messages: MessageView[]; complete: boolean }
  | { kind: "seen"; seen: State["seen"] }
  | { kind: "tab"; tab: TabView }
  | { kind: "select-tab" | "close-tab"; bot: string; id: string }
  | { kind: "bot"; bot: BotView }
  | { kind: "restore"; state: State };

function fromLastDivider(messages: MessageView[]): MessageView[] {
  const index = messages.findLastIndex((m) => m.role === "divider");
  return index > 0 ? messages.slice(index) : messages;
}

function currentHistories(messages: State["messages"]): State["messages"] {
  return Object.fromEntries(Object.entries(messages).map(([tab, list]) => [tab, fromLastDivider(list)]));
}

export function visibleInChat({ card }: MessageView): boolean {
  return card?.ability !== "bucky" || card.card !== "change";
}

export function conversationOf(state: State, tab: string) {
  const messages = state.messages[tab]?.filter(visibleInChat) ?? [];
  if (messages[0]?.role === "divider") return { messages: messages.slice(1), complete: true };
  return { messages, complete: state.complete[tab] ?? false };
}

function merge(list: MessageView[], add: MessageView[]): MessageView[] {
  const byId = new Map(list.map((m) => [m.id, m]));
  for (const m of add) byId.set(m.id, m);
  return fromLastDivider([...byId.values()].sort((a, b) => a.id - b.id));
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
  const next = { ...state, tabs };
  if (tab.closedAt !== null) return closeTab(next, tab.bot, tab.id);
  if (tab.main && !Object.hasOwn(state.layouts, tab.bot)) return selectTab(next, tab.bot, tab.id);
  return next;
}

function layoutsFor({ bots, tabs }: Pick<State, "bots" | "tabs">, saved: State["layouts"] = {}): State["layouts"] {
  const groups = new Map<string, string[]>(bots.map((b) => [b.id, []]));
  for (const tab of tabs) {
    const ids = groups.get(tab.bot) ?? [];
    if (tab.closedAt === null) {
      if (tab.main) ids.unshift(tab.id);
      else ids.push(tab.id);
    }
    groups.set(tab.bot, ids);
  }
  return Object.fromEntries(Array.from(groups, ([bot, ids]) => {
    const previous = Object.hasOwn(saved, bot) ? saved[bot] : undefined;
    const visible = previous && new Set(previous.open);
    const open = visible ? ids.filter((id) => visible.has(id)) : ids;
    const active = previous?.active && open.includes(previous.active) ? previous.active : open[0] ?? null;
    return [bot, { open, active }];
  }));
}

export function tabLayout(state: State, bot: string): TabLayout {
  if (Object.hasOwn(state.layouts, bot)) return state.layouts[bot]!;
  const open = openTabs(state, bot).map((t) => t.id);
  return { open, active: open[0] ?? null };
}

function selectTab(state: State, bot: string, id: string): State {
  const current = tabLayout(state, bot);
  if (current.active === id && Object.hasOwn(state.layouts, bot)) return state;
  if (!state.tabs.some((t) => t.bot === bot && t.id === id && t.closedAt === null)) return state;
  let open = current.open;
  if (!open.includes(id)) {
    const visible = new Set([...open, id]);
    open = openTabs(state, bot).map((t) => t.id).filter((id) => visible.has(id));
  }
  return { ...state, layouts: { ...state.layouts, [bot]: { open, active: id } } };
}

function closeTab(state: State, bot: string, id: string): State {
  const current = tabLayout(state, bot);
  const at = current.open.indexOf(id);
  if (at < 0) return state;
  const open = current.open.filter((t) => t !== id);
  const active = current.active !== id ? current.active : open[at] ?? open[at - 1] ?? null;
  return { ...state, layouts: { ...state.layouts, [bot]: { open, active } } };
}

function without(state: State, bot: string, tab?: string): State {
  const gone = new Set(state.tabs.filter((t) => t.bot === bot && (tab === undefined || t.id === tab)).map((t) => t.id));
  const keep = <T,>(record: Record<string, T>) => Object.fromEntries(Object.entries(record).filter(([tab]) => !gone.has(tab)));
  const live = Object.fromEntries(Object.entries(state.live).filter(([, l]) => tab === undefined ? l.turn.bot !== bot : l.turn.tab !== tab));
  const layouts = { ...state.layouts };
  if (tab === undefined) delete layouts[bot];
  return {
    ...state,
    bots: tab === undefined ? state.bots.filter((b) => b.id !== bot) : state.bots,
    tabs: state.tabs.filter((t) => !gone.has(t.id)),
    layouts,
    messages: keep(state.messages),
    complete: keep(state.complete),
    seen: keep(state.seen),
    live,
    pending: state.pending.filter((p) => tab === undefined ? p.bot !== bot : p.tab !== tab),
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
        inboxUnread: typeof action.state.inboxUnread === "number" ? action.state.inboxUnread : 0,
        inboxSeq: 0,
        messages: currentHistories(action.state.messages),
        seen: mergeSeen(action.state.seen ?? {}, state.seen),
        seq: action.state.bots.some((bot) => !bot.avatarSeed) ? null : action.state.seq,
        layouts: layoutsFor(action.state, action.state.layouts),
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
    case "discard":
      return { ...state, pending: state.pending.filter((p) => p.clientId !== action.clientId) };
    case "older":
      if (!state.tabs.some((t) => t.id === action.tab)) return state;
      return {
        ...state,
        messages: { ...state.messages, [action.tab]: merge(state.messages[action.tab] ?? [], action.messages) },
        complete: { ...state.complete, [action.tab]: action.complete },
      };
    case "tab":
      return withTab(state, action.tab);
    case "select-tab":
      return selectTab(state, action.bot, action.id);
    case "close-tab":
      return closeTab(state, action.bot, action.id);
    case "bot":
      return withBot(state, action.bot);
    case "seen": {
      const seen = mergeSeen(state.seen, action.seen);
      return seen === state.seen ? state : { ...state, seen };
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
      let next: State = { ...state, seq: f.seq, bots: f.bots, tabs: f.tabs, layouts: layoutsFor(f, state.layouts), messages: currentHistories(messages), live: {}, complete: {}, commands: f.commands ?? {}, models: f.models ?? {}, catalogs: f.catalogs ?? {}, inboxUnread: f.inboxUnread ?? 0, inboxSeq: f.seq };
      for (const t of f.turns) next = withTurn(next, t);
      const known = new Set(f.messages.map((m) => m.clientId));
      return { ...next, pending: state.pending.filter((p) => !known.has(p.clientId)) };
    }
    case "event": {
      const next = { ...state, seq: Math.max(state.seq ?? 0, f.seq) };
      if (f.kind === "message") return withMessage(next, f.message);
      if (f.kind === "turn") return withTurn(next, f.turn);
      if (f.kind === "gone") return without(next, f.id);
      if (f.kind === "tab-gone") return without(closeTab(next, f.bot, f.id), f.bot, f.id);
      if (f.kind === "commands") return { ...next, commands: { ...next.commands, [f.bot]: f.commands } };
      if (f.kind === "models") return { ...next, models: { ...next.models, [f.bot]: f.models } };
      if (f.kind === "catalog") return { ...next, catalogs: { ...next.catalogs, [f.bot]: { ...next.catalogs[f.bot], [f.harness]: f.models } } };
      if (f.kind === "tab") return withTab(next, f.tab);
      if (f.kind === "info") return { ...next, infoSeq: { ...next.infoSeq, [f.bot]: f.seq } };
      if (f.kind === "inbox") return { ...next, inboxUnread: f.unread, inboxSeq: f.seq };
      if (f.kind === "bot") return withBot(next, f.bot);
      return next;
    }
    case "made":
      return withBot(state, f.bot);
    case "ready": {
      let next: State = { ...state, seq: f.seq, inboxUnread: f.inboxUnread ?? 0 };
      for (const turn of f.turns ?? []) next = withTurn(next, turn);
      return next;
    }
    case "sent":
      return withMessage(state, f.message);
    case "step": {
      const live = state.live[f.turn];
      if (!live) return state;
      const next = settleDraft({ ...live, steps: fold(live.steps, f.steps) });
      if (f.steps.some((s) => s.kind === "text")) next.draft = "";
      return { ...state, live: { ...state.live, [f.turn]: next } };
    }
    case "delta": {
      const live = state.live[f.turn];
      return live ? { ...state, live: { ...state.live, [f.turn]: settleDraft({ ...live, draft: f.text }) } } : state;
    }
    case "library":
      return { ...state, library: f.sync };
    case "refused":
      return { ...state, pending: state.pending.map((p) => (p.clientId === f.clientId ? { ...p, failed: f.reason } : p)) };
    default:
      return state;
  }
}

/** Keep the running reply visible while the box considers a queued follow-up. */
export function liveTurn(state: State, tab: string): Live | null {
  const turns = Object.values(state.live).filter((l) => l.turn.tab === tab);
  return turns.findLast(l => l.turn.state === "started") ?? turns.findLast(l => l.turn.state !== "queued") ?? turns.at(-1) ?? null;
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
  const last = messages.findLast((m) => m.role !== "owner" && m.role !== "divider" && visibleInChat(m));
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
