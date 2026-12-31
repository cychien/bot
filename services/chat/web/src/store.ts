import { BUILT_IN } from "../../src/abilityFormat";
import { type AttachmentRef, type BotMention, type BotView, type CardView, type Catalogs, type Command, type LibrarySync, type MessageView, type ModelOption, type Need, type ProcessStep, type ServerFrame, type TabView, type TurnView, SNAPSHOT_MESSAGES, arranged, expireAttachments, fold } from "../../src/clientwire";
import type { PositionShare } from "../../src/position";
import type { ComputerView } from "../../src/computerwire";
import { SNAPSHOT_CONVERSATIONS, SNAPSHOT_TABS } from "../../src/sessionLimits";
import { TEXT_LIMIT } from "../../src/wire";

/** A message this device sent that the Desk has not confirmed yet. */
export interface Pending {
  clientId: string;
  bot: string;
  tab: string;
  text: string;
  attachments: AttachmentRef[];
  mentions?: BotMention[];
  position?: PositionShare;
  at: number;
  failed: string | null;
}

export interface Live {
  turn: TurnView;
  steps: ProcessStep[];
  draft: string;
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
  /** How many the Inbox lists. */
  inboxUnread: number;
  /** What needs the owner now, the newest first. */
  needs: Need[];
  inboxSeq: number;
  /** The seq of each scope's last `info` event: a panel showing that scope reloads when it moves. */
  infoSeq: Record<string, number>;
  /** The last event this device has, and the account whose log it counts in; null until the Desk said. */
  seq: number | null;
  account: string | null;
  bots: BotView[];
  /** The sessions this device knows of: each bot's recent ones, and any it opened. The server keeps the rest. */
  tabs: TabView[];
  layouts: Record<string, TabLayout>;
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
  /** The owner's computers that lend their bots something. */
  computers: ComputerView[];
}

export const EMPTY: State = { seq: null, account: null, bots: [], tabs: [], layouts: {}, messages: {}, live: {}, pending: [], complete: {}, commands: {}, models: {}, catalogs: {}, seen: {}, library: null, infoSeq: {}, inboxUnread: 0, needs: [], inboxSeq: 0, computers: [] };

/** The shape `saved` keeps a state in. */
const FORMAT = 2;

export type SavedState = Omit<State, "seen"> & { format: number; seen?: State["seen"] };

/** What is worth keeping on the device: the latest messages of each bot's recent sessions, as a snapshot brings them. */
export function saved(state: State): SavedState {
  const kept = new Set(Object.values(state.layouts).map((l) => l.active));
  for (const { id: bot } of state.bots) {
    const recent = state.tabs.filter((t) => t.bot === bot && state.messages[t.id]).sort((a, b) => b.lastActivityAt - a.lastActivityAt);
    for (const { id } of recent.slice(0, SNAPSHOT_CONVERSATIONS)) kept.add(id);
  }
  const messages: State["messages"] = {};
  const complete: State["complete"] = {};
  for (const [tab, list] of Object.entries(state.messages)) {
    if (!kept.has(tab)) continue;
    messages[tab] = list.slice(-SNAPSHOT_MESSAGES);
    if (state.complete[tab] && list.length <= SNAPSHOT_MESSAGES) complete[tab] = true;
  }
  const live = Object.fromEntries(Object.entries(state.live).map(([id, turn]) => [id, { ...turn, draft: "" }]));
  const pending = state.pending.filter(message => !message.position);
  return { ...state, format: FORMAT, seen: {}, messages, complete, live, pending };
}

function without<T extends object, K extends keyof T>(value: T, key: K): Omit<T, K> {
  const { [key]: _, ...rest } = value;
  return rest;
}

export function cacheChanges(previous: State | null, state: State) {
  return {
    chat: !previous || (Object.keys(state) as (keyof State)[]).some((key) => key !== "live" && key !== "seen" && state[key] !== previous[key]),
    seen: state.seen !== previous?.seen,
  };
}

export function mergeSeen(current: State["seen"], incoming: State["seen"]): State["seen"] {
  let next = current;
  for (const [tab, id] of Object.entries(incoming)) {
    if (id <= (current[tab] ?? -1)) continue;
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
  | { kind: "order"; bots: string[] }
  | { kind: "restore"; state: SavedState };

export function visibleInChat({ card }: MessageView): boolean {
  return card?.ability !== "bucky" || card.card !== "change";
}

export function conversationOf(state: State, tab: string) {
  return { messages: state.messages[tab]?.filter(visibleInChat) ?? [], complete: state.complete[tab] ?? false };
}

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
  const previous = kept.at(-1)?.id ?? 0;
  const firstReply = message.role === "bot" && state.seen[message.tab] === undefined && message.id > previous;
  const seen = firstReply ? { ...state.seen, [message.tab]: previous } : state.seen;
  return { ...state, messages, pending, seen };
}

function withoutMessage(state: State, { tab, id }: MessageView): State {
  const messages = state.messages[tab];
  return messages ? { ...state, messages: { ...state.messages, [tab]: messages.filter((m) => m.id !== id) } } : state;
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

function withOrder(state: State, bots: string[]): State {
  return { ...state, bots: arranged(state.bots, bots, (bot) => bot.id) };
}

/** What the owner saw on another device is seen here too. */
function seenIn(tabs: readonly TabView[]): State["seen"] {
  return Object.fromEntries(tabs.flatMap(({ id, seen }) => (seen === undefined ? [] : [[id, seen]])));
}

function withTab(state: State, tab: TabView): State {
  const tabs = state.tabs.some((t) => t.id === tab.id) ? state.tabs.map((t) => (t.id === tab.id ? tab : t)) : [...state.tabs, tab];
  const next = { ...state, tabs, seen: mergeSeen(state.seen, seenIn([tab])) };
  if (tab.closedAt !== null) return closeTab(next, tab.bot, tab.id);
  if (tab.main && !Object.hasOwn(state.layouts, tab.bot)) return selectTab(next, tab.bot, tab.id);
  return next;
}

/** The session a device opens a bot with before it has chosen any: the one used last. */
function firstTab(tabs: TabView[]): string | null {
  const open = tabs.filter((t) => t.closedAt === null && (!t.automation || t.joined));
  return open.reduce<TabView | null>((last, t) => (last && last.lastActivityAt >= t.lastActivityAt ? last : t), null)?.id ?? null;
}

function layoutsFor({ bots, tabs }: Pick<State, "bots" | "tabs">, saved: State["layouts"] = {}): State["layouts"] {
  const known = new Set(tabs.filter((t) => t.closedAt === null).map((t) => t.id));
  return Object.fromEntries(bots.map(({ id: bot }) => {
    const previous = Object.hasOwn(saved, bot) ? saved[bot] : undefined;
    if (!previous) {
      const first = firstTab(tabs.filter((t) => t.bot === bot));
      return [bot, { open: first ? [first] : [], active: first }];
    }
    const open = previous.open.filter((id) => known.has(id));
    return [bot, { open, active: previous.active && open.includes(previous.active) ? previous.active : open[0] ?? null }];
  }));
}

/** The tabs this device holds open that a full snapshot had no room for. */
function leftOut(state: State, tabs: TabView[]): TabView[] {
  const sent = new Set(tabs.map((t) => t.id));
  const count = new Map<string, number>();
  for (const { bot } of tabs) count.set(bot, (count.get(bot) ?? 0) + 1);
  return state.tabs
    .filter((t) => (count.get(t.bot) ?? 0) >= SNAPSHOT_TABS && !sent.has(t.id) && t.closedAt === null && state.layouts[t.bot]?.open.includes(t.id))
    .map((t) => ({ ...t, running: false, queued: false }));
}

export function tabLayout(state: State, bot: string): TabLayout {
  if (Object.hasOwn(state.layouts, bot)) return state.layouts[bot]!;
  const first = firstTab(state.tabs.filter((t) => t.bot === bot));
  return { open: first ? [first] : [], active: first };
}

function selectTab(state: State, bot: string, id: string): State {
  const { open, active } = tabLayout(state, bot);
  if (active === id && Object.hasOwn(state.layouts, bot)) return state;
  if (!state.tabs.some((t) => t.bot === bot && t.id === id && t.closedAt === null)) return state;
  return { ...state, layouts: { ...state.layouts, [bot]: { open: open.includes(id) ? open : [...open, id], active: id } } };
}

function closeTab(state: State, bot: string, id: string): State {
  const current = tabLayout(state, bot);
  const at = current.open.indexOf(id);
  if (at < 0) return state;
  const open = current.open.filter((t) => t !== id);
  const active = current.active !== id ? current.active : open[at] ?? open[at - 1] ?? null;
  return { ...state, layouts: { ...state.layouts, [bot]: { open, active } } };
}

function withoutBot(state: State, bot: string, tab?: string): State {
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
      // Turns still going stay, since the catch-up after `seq` carries each later change to them; their draft does not,
      // as deltas are never logged. Of a state in an older shape only what the server does not have is kept.
      if (action.state.format !== FORMAT) {
        const { layouts = {}, pending = [], seen = {} } = action.state;
        return { ...state, layouts, pending, seen: mergeSeen(seen, state.seen) };
      }
      return {
        ...without(action.state, "format"),
        account: action.state.account ?? null,
        needs: action.state.needs ?? [],
        inboxSeq: 0,
        seen: mergeSeen(action.state.seen ?? {}, state.seen),
        seq: !action.state.account || action.state.bots.some((bot) => !bot.avatarSeed) ? null : action.state.seq,
        layouts: layoutsFor(action.state, action.state.layouts),
        library: null,
        computers: [],
        infoSeq: {},
        live: Object.fromEntries(Object.entries(action.state.live ?? {}).map(([id, live]) => [id, { ...live, draft: "" }])),
      };
    case "pending": {
      const next = action.pending;
      const pending = state.pending.filter(p => {
        if (p.clientId === next.clientId) return false;
        if (!p.failed || !next.position) return true;
        return p.bot !== next.bot || p.tab !== next.tab || p.position?.card !== next.position.card;
      });
      return { ...state, pending: [...pending, next] };
    }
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
    case "order":
      return withOrder(state, action.bots);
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
      const account = f.account ?? state.account;
      if (state.account !== null && account !== state.account) return frame(EMPTY, f);
      const tabs = [...f.tabs, ...leftOut(state, f.tabs)];
      const messages: Record<string, MessageView[]> = {};
      for (const m of f.messages) (messages[m.tab] ??= []).push(m);
      let next: State = { ...state, seq: f.seq, account, bots: f.bots, tabs, layouts: layoutsFor({ bots: f.bots, tabs }, state.layouts), messages, live: {}, complete: {}, commands: f.commands ?? {}, models: f.models ?? {}, catalogs: f.catalogs ?? {}, inboxUnread: f.inboxUnread ?? 0, needs: f.needs ?? [], inboxSeq: f.seq, computers: f.computers ?? [], seen: mergeSeen(state.seen, seenIn(tabs)) };
      for (const t of f.turns) next = withTurn(next, t);
      const known = new Set(f.messages.map((m) => m.clientId));
      return { ...next, pending: state.pending.filter((p) => !known.has(p.clientId)) };
    }
    case "event": {
      const next = { ...state, seq: Math.max(state.seq ?? 0, f.seq) };
      if (f.kind === "message") return withMessage(next, f.message);
      if (f.kind === "files-expired") {
        const keys = new Set(f.keys);
        const messages = { ...state.messages };
        for (const [tab, list] of Object.entries(messages)) messages[tab] = expireAttachments(list, keys);
        return { ...next, messages };
      }
      if (f.kind === "unsent") return withoutMessage(next, f.message);
      if (f.kind === "turn") return withTurn(next, f.turn);
      if (f.kind === "gone") return withoutBot(next, f.id);
      if (f.kind === "tab-gone") return withoutBot(closeTab(next, f.bot, f.id), f.bot, f.id);
      if (f.kind === "commands") return { ...next, commands: { ...next.commands, [f.bot]: f.commands } };
      if (f.kind === "models") return { ...next, models: { ...next.models, [f.bot]: f.models } };
      if (f.kind === "catalog") return { ...next, catalogs: { ...next.catalogs, [f.bot]: { ...next.catalogs[f.bot], [f.harness]: f.models } } };
      if (f.kind === "tab") return withTab(next, f.tab);
      if (f.kind === "info") return { ...next, infoSeq: { ...next.infoSeq, [f.bot]: f.seq } };
      if (f.kind === "inbox") return { ...next, inboxUnread: f.unread, needs: f.needs ?? [], inboxSeq: f.seq };
      if (f.kind === "bot") return withBot(next, f.bot);
      if (f.kind === "order") return withOrder(next, f.bots);
      return next;
    }
    case "made":
      return withBot(state, f.bot);
    case "ready": {
      let next: State = { ...state, seq: f.seq, account: f.account ?? state.account, inboxUnread: f.inboxUnread ?? 0, needs: f.needs ?? [], computers: f.computers ?? [] };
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
    case "computers":
      return { ...state, computers: f.computers };
    case "refused":
      return { ...state, pending: state.pending.map((p) => (p.clientId === f.clientId ? { ...p, failed: f.reason } : p)) };
    default:
      return state;
  }
}

/** Keep the running reply visible while the box considers a queued follow-up. */
export function liveTurn(state: State, tab: string): Live | null {
  const turns = Object.values(state.live).filter((l) => l.turn.tab === tab);
  return turns.findLast(l => l.turn.state === "started") ?? turns.findLast(l => l.turn.state !== "queued") ?? turns.find(l => l.turn.team === "waiting") ?? turns.at(-1) ?? null;
}

/** Whether the bot has begun the turn, so nothing but a broken link keeps it quiet. */
export function taken({ state }: TurnView): boolean {
  return state === "accepted" || state === "started";
}

/** The turns that the owner's messages become if the running one, which has not read them, never does. */
export function unreadBy(state: State, tab: string): ReadonlyMap<string, TurnView> {
  const live = liveTurn(state, tab);
  if (!live || !taken(live.turn) || live.turn.stopping) return new Map();
  const waits = new Map<string, TurnView>();
  for (const { turn } of Object.values(state.live)) {
    if (turn.tab !== tab || turn.id === live.turn.id || taken(turn)) continue;
    if (turn.team) break;
    waits.set(turn.id, turn);
  }
  return waits;
}

/** The question of this conversation that still waits for the owner: a message of theirs answers every open one. */
export function openQuestion(state: State, tab: string): CardView | null {
  const messages = state.messages[tab] ?? [];
  const asked = messages.findLast((m) => m.card?.ability === BUILT_IN && m.card?.card === "question" && m.card?.state === "open");
  if (!asked) return null;
  const said = messages.some((m) => m.role === "owner" && m.id > asked.id) || state.pending.some((p) => (p.tab ?? mainTabOf(p.bot)) === tab && !p.failed);
  return said ? null : asked.card!;
}

export function mainTabOf(bot: string): string {
  return `main:${bot}`;
}

export function openTabs(state: State, bot: string): TabView[] {
  return state.tabs.filter((t) => t.bot === bot && t.closedAt === null);
}

/** Whether History lists a session: the owner had a part in it, or the bot wrote there for them. */
export function inHistory(state: State, tab: TabView): boolean {
  if (tab.automation) return tab.joined === true;
  return tab.title !== "" || tab.view === "terminal" || conversationStarted(state.messages[tab.id] ?? []);
}

/** The bot's sessions used last. */
export function recentSessions(state: State, bot: string): TabView[] {
  return openTabs(state, bot).filter((t) => inHistory(state, t)).sort((a, b) => b.lastActivityAt - a.lastActivityAt);
}

/** The loudest mark among the sessions out of view, which only History shows. */
export function markElsewhere(state: State, bot: string, inView = tabLayout(state, bot).open): "needs" | "unread" | null {
  const marks = state.tabs.filter((t) => t.bot === bot && !inView.includes(t.id) && inHistory(state, t)).map((t) => markOf(state, t));
  return marks.includes("needs") ? "needs" : marks.includes("unread") ? "unread" : null;
}

export interface MessageTarget {
  tab: string;
  message: number;
}

export function newestUnread(state: State, bot: string): MessageTarget | null {
  let newest: MessageTarget | null = null;
  for (const tab of state.tabs) {
    if (tab.bot !== bot || tab.closedAt !== null || !inHistory(state, tab)) continue;
    const reply = unreadReply(state, tab);
    if (reply && (!newest || reply.id > newest.message)) newest = { tab: tab.id, message: reply.id };
  }
  return newest;
}

export function landing(state: State, bot: string): MessageTarget | null {
  const need = state.needs.find((n) => n.bot === bot);
  return need ? { tab: need.tab, message: need.id } : newestUnread(state, bot);
}

/** What a session's mark says, the loudest first: it needs the owner, it works, it waits for a slot, or it answered
 * since this device showed it. */
export type Mark = "needs" | "running" | "queued" | "unread" | null;

export function markOf(state: State, tab: TabView): Mark {
  if (state.needs.some((need) => need.tab === tab.id)) return "needs";
  if (tab.running) return "running";
  if (tab.queued) return "queued";
  return unreadReply(state, tab) ? "unread" : null;
}

function unreadReply(state: State, { id, automation }: TabView): MessageView | undefined {
  const seen = state.seen[id];
  const messages = state.messages[id];
  if (seen === undefined || !messages || (messages.at(-1)?.id ?? 0) <= seen) return;
  return messages.findLast((m) => {
    if (m.id <= seen || m.role === "owner" || m.role === "note" || !visibleInChat(m)) return false;
    if (m.turn?.startsWith("d:") || (automation && m.turn && /^[re]:/.test(m.turn))) return false;
    if (m.outcome?.kind === "stopped" || (m.outcome?.kind === "done" && !m.text.trim() && !m.attachments.length)) return false;
    return !state.needs.some((need) => need.id === m.id);
  });
}

/** How many of a bot's tabs run now. */
export function runningCount(state: State, bot: string): number {
  return state.tabs.filter((t) => t.bot === bot && t.running).length;
}

/** Whether a tab holds a conversation: anything but the Desk's notes, such as "X is ready.". */
export function conversationStarted(messages: readonly MessageView[]): boolean {
  return messages.some((m) => m.role !== "note");
}
