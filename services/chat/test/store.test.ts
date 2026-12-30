// The client's state as frames arrive: messages per tab, the tab bar's marks, and a cache saved before tabs.
import { describe, expect, it } from "vitest";
import type { BotView, MessageView, Need, ServerFrame, TabView, TurnView } from "../src/clientwire";
import type { AbilityView } from "../src/abilities";
import type { Settings, Version } from "../src/config";
import { SNAPSHOT_CONVERSATIONS, SNAPSHOT_TABS } from "../src/sessionLimits";
import { TEXT_LIMIT, cut } from "../src/wire";
import { POSITION_LABEL } from "../src/position";
import { abilityUses } from "../web/src/abilityUses";
import { activitySummary, change, describe as describe_, latestVersions } from "../web/src/history";
import { EMPTY, cacheChanges, type SavedState, type State, conversationOf, conversationStarted, landing, liveTurn, markOf, markElsewhere, newestUnread, openTabs, recentSessions, reduce, runningCount, saved as stored, tabLayout, unreadBy } from "../web/src/store";
import { botStatus } from "../web/src/botStatus";

it("caches ordinary drafts without persisting device positions or replaying them after a reload", () => {
  const draft = { clientId: "one", bot: "brew", tab: "chat", text: "keep", attachments: [], at: 1, failed: null };
  const position = { card: "q:here", latitude: 12.345, longitude: 67.89, radius: 100, timestamp: 1 };
  const state = { ...EMPTY, pending: [draft, { ...draft, clientId: "two", text: POSITION_LABEL, position }] };
  expect(stored(state).pending).toEqual([draft]);
  expect(state.pending).toHaveLength(2);
});

it("replaces only a failed location submission for the same request on retry", () => {
  const position = { card: "q:here", latitude: 12.345, longitude: 67.89, radius: 100, timestamp: 1 };
  const failed = { clientId: "expired", bot: "brew", tab: "a", text: POSITION_LABEL, attachments: [], position, at: 1, failed: "Expired" };
  const other = { ...failed, clientId: "other", position: { ...position, card: "q:elsewhere" } };
  const draft = { ...failed, clientId: "draft", text: "keep", position: undefined };
  const retry = { ...failed, clientId: "fresh", position: { ...position, timestamp: 2 }, failed: null };
  const state = { ...EMPTY, pending: [failed, other, draft] };
  expect(reduce(state, { kind: "pending", pending: retry }).pending).toEqual([other, draft, retry]);
});

const tab = (id: string, extra: Partial<TabView> = {}): TabView => ({ id, bot: "brew", title: id, main: false, closedAt: null, running: false, queued: false, lastActivityAt: 0, model: null, effort: null, harness: "claude", ...extra });
const message = (id: number, tabId: string, extra: Partial<MessageView> = {}): MessageView => ({
  id,
  bot: "brew",
  tab: tabId,
  role: "bot",
  text: `m${id}`,
  turn: null,
  outcome: null,
  clientId: null,
  attachments: [],
  card: null,
  process: null,
  at: 0,
  ...extra,
});
const snapshot = (tabs: TabView[], messages: MessageView[]): State =>
  reduce(EMPTY, { kind: "frame", frame: { t: "snapshot", seq: 1, bots: [{ id: "brew", name: "brew", online: true, state: "ready", paused: false, job: null, model: null, efforts: {}, harness: "claude", harnesses: ["claude"], provider: "sprites", avatar: null, avatarSeed: "k1" }], tabs, messages, turns: [], commands: {}, models: {} } });

it("marks expired attachments in every loaded tab without dropping the messages or other files", () => {
  const file = { key: "expired", name: "movie.mp4", mime: "video/mp4", size: 30_000_000 };
  const keep = { ...file, key: "keep" };
  const state = snapshot([tab("one"), tab("two")], [
    message(1, "one", { role: "owner", attachments: [file, keep] }),
    message(2, "two", { role: "owner", attachments: [file] }),
  ]);
  const next = reduce(state, { kind: "frame", frame: { t: "event", seq: 2, kind: "files-expired", keys: [file.key] } });
  const expired = { ...file, expired: true };
  expect(next.messages.one[0]).toMatchObject({ text: "m1", attachments: [expired, keep] });
  expect(next.messages.two[0].attachments).toEqual([expired]);
  expect(state.messages.one[0].attachments[0]).not.toHaveProperty("expired");
});

describe("another account on the same device", () => {
  const frame = (account: string, bot: string): ServerFrame => ({
    t: "snapshot", seq: 1, account, bots: [{ ...snapshot([], []).bots[0]!, id: bot, name: bot }], tabs: [tab(`${bot}-tab`, { bot })], messages: [], turns: [], commands: {}, models: {},
  });
  const used = (account: string) => reduce(
    reduce(reduce(EMPTY, { kind: "frame", frame: frame(account, "ada") }), { kind: "pending", pending: { clientId: "p", bot: "ada", tab: "ada-tab", text: "for Ada", attachments: [], at: 1, failed: null } }),
    { kind: "seen", seen: { "ada-tab": 4 } },
  );

  it("sees nothing of the one before: no bot, unsent message, open tab or read mark", () => {
    expect(reduce(used("eve"), { kind: "frame", frame: frame("dana", "kim") })).toEqual(reduce(EMPTY, { kind: "frame", frame: frame("dana", "kim") }));
  });

  it("is told apart from the same account coming back, whose unsent messages and read marks stay", () => {
    const back = reduce(used("eve"), { kind: "frame", frame: frame("eve", "ada") });
    expect(back.pending).toHaveLength(1);
    expect(back.seen).toEqual({ "ada-tab": 4 });
  });

  it("is known from the cache on, and a cache that does not say whose it is asks for everything again", () => {
    const cached = structuredClone(stored(used("eve")));
    expect(reduce(EMPTY, { kind: "restore", state: cached })).toMatchObject({ account: "eve", seq: 1 });
    const { account: _, ...older } = cached;
    const restored = reduce(EMPTY, { kind: "restore", state: older as SavedState });
    expect(restored).toMatchObject({ account: null, seq: null });
    const fresh = reduce(restored, { kind: "frame", frame: frame("eve", "bea") });
    expect(fresh).toMatchObject({ account: "eve", bots: [{ id: "bea" }], pending: [{ clientId: "p" }] });
  });
});

describe("tabs in the client", () => {
  it("keeps the live draft on screen when a follow-up waits for steering", () => {
    const turn = { id: "c:a", bot: "brew", tab: "a", steps: [] };
    const state = snapshot([tab("a")], []);
    const running = reduce(state, { kind: "frame", frame: { t: "event", seq: 2, kind: "turn", turn: { ...turn, state: "started" } } });
    const writing = reduce(running, { kind: "frame", frame: { t: "delta", bot: "brew", tab: "a", turn: turn.id, text: "Today" } });
    const queued = reduce(writing, { kind: "frame", frame: { t: "event", seq: 3, kind: "turn", turn: { ...turn, id: "c:z", state: "queued" } } });
    expect(liveTurn(queued, "a")?.draft).toBe("Today");
  });

  it("syncs Inbox badges independently of tab reads and refreshes counts on reconnect", () => {
    const state = snapshot([tab("a")], [message(1, "a")]);
    const received = reduce(state, { kind: "frame", frame: { t: "event", seq: 2, kind: "inbox", unread: 1, needs: [{ id: 1, bot: "brew", tab: "a", kind: "approval" }] } });
    const seen = reduce(received, { kind: "seen", seen: { a: 1 } });
    expect(seen.inboxUnread).toBe(1);
    expect(seen.needs).toHaveLength(1);
    expect(seen.inboxSeq).toBe(2);
    expect(reduce(seen, { kind: "frame", frame: { t: "ready", seq: 3 } })).toMatchObject({ inboxUnread: 0, needs: [] });
  });

  it("hides legacy Undo and rule approval cards without losing history or other cards", () => {
    const a = tab("a");
    const card = { id: "v:1", ability: "bucky", card: "change", data: { pending: false }, state: "open" as const, outcome: null };
    const activity = message(1, "a", { role: "card", card });
    const state = snapshot([a], [activity]);
    expect(conversationOf(state, "a").messages).toEqual([]);
    expect(state.messages.a).toEqual([activity]);
    expect(markOf(state, a)).toBeNull();

    const approval = message(2, "a", { role: "card", card: { ...card, id: "v:2", data: { pending: true } } });
    const other = message(3, "a", { role: "card", card: { ...card, id: "c:3", ability: "coding", card: "change-ready" } });
    const next = reduce(snapshot([a], [activity, approval, other]), { kind: "seen", seen: { a: 1 } });
    expect(conversationOf(next, "a").messages).toEqual([other]);
    expect(markOf(next, a)).toBe("unread");
  });

  it("keeps open tabs and the selected session per bot on this device, including an empty tab bar", () => {
    const tabs = [tab("main:brew", { main: true, lastActivityAt: 9 }), tab("a"), tab("b"), tab("main:seo", { main: true, bot: "seo" })];
    const original = snapshot(tabs, [message(1, "a")]);
    let state = reduce(original, { kind: "select-tab", bot: "brew", id: "b" });
    state = reduce(state, { kind: "select-tab", bot: "brew", id: "a" });
    state = reduce(state, { kind: "close-tab", bot: "brew", id: "main:brew" });
    state = reduce(state, { kind: "close-tab", bot: "seo", id: "main:seo" });
    expect(cacheChanges(original, state).chat).toBe(true);
    expect(state.tabs).toBe(original.tabs);
    expect(state.messages).toBe(original.messages);
    expect(tabLayout(state, "seo")).toEqual({ open: [], active: null });
    state = reduce(EMPTY, { kind: "restore", state: structuredClone(stored(state)) });
    expect(tabLayout(state, "brew")).toEqual({ open: ["b", "a"], active: "a" });
    expect(tabLayout(original, "seo")).toEqual({ open: ["main:seo"], active: "main:seo" });
    state = reduce(state, { kind: "close-tab", bot: "brew", id: "a" });
    expect(tabLayout(state, "brew")).toEqual({ open: ["b"], active: "b" });
    state = reduce(state, { kind: "close-tab", bot: "brew", id: "b" });
    expect(tabLayout(state, "brew")).toEqual({ open: [], active: null });
    state = reduce(state, { kind: "select-tab", bot: "brew", id: "a" });
    expect(tabLayout(state, "brew")).toEqual({ open: ["a"], active: "a" });
    expect(state.messages.a).toEqual([message(1, "a")]);
  });

  it("opens a bot on a new device with the session used last alone, not an automation's run", () => {
    const state = snapshot([tab("main:brew", { main: true, lastActivityAt: 1 }), tab("a", { lastActivityAt: 8 }), tab("b", { lastActivityAt: 5 }), tab("run", { automation: "daily", lastActivityAt: 9 })], []);
    expect(tabLayout(state, "brew")).toEqual({ open: ["a"], active: "a" });
  });

  it("keeps an open tab that a full snapshot had no room for, but not one that is gone from a small one", () => {
    const old = tab("old", { running: true });
    const state = snapshot([old, tab("a", { lastActivityAt: 5 })], []);
    const opened = reduce(reduce(state, { kind: "select-tab", bot: "brew", id: "a" }), { kind: "select-tab", bot: "brew", id: "old" });
    const next = (tabs: TabView[]) => reduce(opened, { kind: "frame", frame: { t: "snapshot", seq: 9, bots: opened.bots, tabs, messages: [], turns: [], commands: {}, models: {} } });
    const full = next(Array.from({ length: SNAPSHOT_TABS }, (_, i) => tab(`t${i}`)));
    expect(tabLayout(full, "brew")).toEqual({ open: ["a", "old"], active: "old" });
    expect(full.tabs.find((t) => t.id === "old")).toEqual({ ...old, running: false });
    expect(tabLayout(next([tab("a")]), "brew")).toEqual({ open: ["a"], active: "a" });
  });

  it("keeps on the device only the latest messages of recent sessions and of the one on screen", () => {
    const tabs = Array.from({ length: 40 }, (_, i) => tab(`t${i}`, { lastActivityAt: i }));
    let id = 0;
    const state = reduce(snapshot(tabs, tabs.flatMap((t) => Array.from({ length: 60 }, () => message(++id, t.id)))), { kind: "select-tab", bot: "brew", id: "t0" });
    const kept = stored(reduce(state, { kind: "older", tab: "t0", messages: [], complete: true }));
    expect(Object.keys(kept.messages)).toHaveLength(SNAPSHOT_CONVERSATIONS + 1);
    expect(kept.messages.t0).toHaveLength(50);
    expect(kept.messages.t0!.at(-1)!.id).toBe(60);
    expect(kept.complete).toEqual({});
  });

  it("keeps the local selection across incoming sessions and snapshots, pruning sessions that disappeared", () => {
    let state = snapshot([tab("a", { lastActivityAt: 1 }), tab("b")], []);
    state = reduce(state, { kind: "select-tab", bot: "brew", id: "b" });
    state = reduce(state, { kind: "frame", frame: { t: "event", seq: 2, kind: "tab", tab: tab("elsewhere") } });
    expect(tabLayout(state, "brew")).toEqual({ open: ["a", "b"], active: "b" });
    state = reduce(state, { kind: "frame", frame: { t: "snapshot", seq: 3, bots: state.bots, tabs: [tab("a"), tab("elsewhere")], messages: [], turns: [], commands: {}, models: {} } });
    expect(tabLayout(state, "brew")).toEqual({ open: ["a"], active: "a" });
    state = reduce(state, { kind: "close-tab", bot: "brew", id: "a" });
    state = reduce(state, { kind: "frame", frame: { t: "snapshot", seq: 4, bots: state.bots, tabs: [tab("a"), tab("elsewhere")], messages: [], turns: [], commands: {}, models: {} } });
    expect(tabLayout(state, "brew")).toEqual({ open: [], active: null });
  });

  it("removes a deleted tab and its cached data, ignoring a page of history that arrives late", () => {
    let state = snapshot([tab("a", { lastActivityAt: 1 }), tab("b")], [message(1, "a"), message(2, "b")]);
    state = reduce(state, { kind: "select-tab", bot: "brew", id: "b" });
    state = reduce(state, { kind: "seen", seen: { a: 1 } });
    state = reduce(state, { kind: "frame", frame: { t: "event", seq: 2, kind: "tab-gone", bot: "brew", id: "a" } });
    state = reduce(state, { kind: "older", tab: "a", messages: [message(1, "a")], complete: true });
    expect(tabLayout(state, "brew")).toEqual({ open: ["b"], active: "b" });
    expect(state.messages).toEqual({ b: [message(2, "b")] });
    expect(state.seen).toEqual({});
    expect(state.complete).toEqual({});
    state = reduce(state, { kind: "frame", frame: { t: "event", seq: 3, kind: "tab-gone", bot: "brew", id: "b" } });
    expect(tabLayout(state, "brew")).toEqual({ open: [], active: null });
    expect(state.tabs).toEqual([]);
  });

  it("keeps each tab's messages apart, and lists what the bot has open", () => {
    const state = snapshot(
      [tab("a"), tab("main:brew", { main: true }), tab("old", { closedAt: 5 }), tab("b", { running: true })],
      [message(1, "main:brew"), message(2, "a"), message(3, "a")],
    );
    expect(Object.fromEntries(Object.entries(state.messages).map(([k, v]) => [k, v.map((m) => m.id)]))).toEqual({ "main:brew": [1], a: [2, 3] });
    expect(openTabs(state, "brew").map((t) => t.id)).toEqual(["a", "main:brew", "b"]);
    expect(runningCount(state, "brew")).toBe(1);
  });

  it("offers the sessions used last, without those nobody used and runs the owner did not join", () => {
    const state = snapshot([
      tab("main:brew", { main: true, title: "", lastActivityAt: 100 }),
      tab("new", { title: "", lastActivityAt: 90 }),
      tab("shell", { title: "", view: "terminal", lastActivityAt: 80 }),
      tab("run", { automation: "daily", lastActivityAt: 70 }),
      tab("joined", { automation: "daily", joined: true, lastActivityAt: 60 }),
      tab("a", { lastActivityAt: 10 }),
      tab("b", { lastActivityAt: 50 }),
      tab("other", { bot: "seo" }),
    ], []);
    expect(recentSessions(state, "brew").map((t) => t.id)).toEqual(["shell", "joined", "b", "a"]);
  });

  it("tells of a new reply in a session shut on this device, until it is read", () => {
    let state = snapshot([tab("a", { lastActivityAt: 1 }), tab("b"), tab("never-shown")], [message(1, "a"), message(2, "b"), message(3, "never-shown")]);
    state = reduce(state, { kind: "seen", seen: { a: 1, b: 2 } });
    expect(markElsewhere(state, "brew")).toBeNull();
    state = reduce(state, { kind: "frame", frame: { t: "event", seq: 2, kind: "message", message: message(4, "a") } });
    expect(markElsewhere(state, "brew")).toBeNull();
    state = reduce(state, { kind: "frame", frame: { t: "event", seq: 3, kind: "message", message: message(5, "b") } });
    expect(markElsewhere(state, "brew")).toBe("unread");
    state = reduce(state, { kind: "seen", seen: { b: 5 } });
    expect(markElsewhere(state, "brew")).toBeNull();
    const needs = [{ id: 6, bot: "brew", tab: "b", kind: "question" as const }];
    state = reduce(state, { kind: "frame", frame: { t: "event", seq: 4, kind: "inbox", unread: 1, needs } });
    expect(markElsewhere(reduce(state, { kind: "seen", seen: { b: 6 } }), "brew")).toBe("needs");
  });

  it("tells on a phone, which shows one session at a time, of the other open ones too", () => {
    let state = snapshot([tab("a", { lastActivityAt: 1 }), tab("b")], [message(1, "a"), message(2, "b")]);
    state = reduce(state, { kind: "seen", seen: { a: 1, b: 2 } });
    state = reduce(state, { kind: "frame", frame: { t: "event", seq: 2, kind: "message", message: message(3, "a") } });
    expect(markElsewhere(state, "brew")).toBeNull();
    expect(markElsewhere(state, "brew", ["a"])).toBeNull();
    expect(markElsewhere(state, "brew", ["b"])).toBe("unread");
  });

  it("leaves an automation's result to the Inbox, and marks its session only for an answer to the owner", () => {
    const run = tab("run", { automation: "daily", joined: true });
    let state = reduce(snapshot([run], [message(1, "run")]), { kind: "seen", seen: { run: 1 } });
    state = reduce(state, { kind: "frame", frame: { t: "event", seq: 2, kind: "message", message: message(2, "run", { turn: "r:brew:daily:1" }) } });
    expect(markOf(state, run)).toBeNull();
    expect(newestUnread(state, "brew")).toBeNull();
    state = reduce(state, { kind: "frame", frame: { t: "event", seq: 3, kind: "message", message: message(3, "run", { turn: "c:1" }) } });
    expect(markOf(state, run)).toBe("unread");
    expect(newestUnread(state, "brew")).toEqual({ tab: "run", message: 3 });
  });

  it("counts a result that a routine posted in a chat as that chat's new reply", () => {
    const a = tab("a");
    let state = reduce(snapshot([a], [message(1, "a")]), { kind: "seen", seen: { a: 1 } });
    const run = { kind: "routine" as const, automation: "daily", title: "Daily", tab: "run" };
    state = reduce(state, { kind: "frame", frame: { t: "event", seq: 2, kind: "message", message: message(2, "a", { turn: null, run }) } });
    expect(markOf(state, a)).toBe("unread");
    expect(newestUnread(state, "brew")).toEqual({ tab: "a", message: 2 });
  });

  it("marks a live reply on a device that has not opened that session, without marking its old history", () => {
    const a = tab("a");
    let state = snapshot([a], [message(1, "a")]);
    expect(newestUnread(state, "brew")).toBeNull();
    state = reduce(state, { kind: "frame", frame: { t: "event", seq: 2, kind: "message", message: message(2, "a") } });
    expect(newestUnread(state, "brew")).toEqual({ tab: "a", message: 2 });
    expect(markOf(state, a)).toBe("unread");
    state = reduce(state, { kind: "seen", seen: { a: 2 } });
    expect(newestUnread(state, "brew")).toBeNull();
  });

  it("targets the latest unread reply even while another session works or needs attention", () => {
    const a = tab("a", { running: true });
    let state = snapshot([a, tab("b"), tab("c")], [
      message(1, "b"), message(2, "a"), message(3, "b", { role: "owner" }),
      message(4, "b", { role: "note" }), message(5, "b", { text: "", outcome: { kind: "done" } }),
      message(6, "c", { text: "", outcome: { kind: "stopped" } }),
      message(7, "c", { role: "card" }),
    ]);
    state = reduce(state, { kind: "seen", seen: { a: 0, b: 0, c: 0 } });
    const needs = [{ id: 7, bot: "brew", tab: "c", kind: "question" as const }];
    state = reduce(state, { kind: "frame", frame: { t: "event", seq: 2, kind: "inbox", unread: 1, needs } });
    expect(landing(state, "brew")).toEqual({ tab: "c", message: 7 });
    expect(newestUnread(state, "brew")).toEqual({ tab: "a", message: 2 });
    expect(markOf(state, a)).toBe("running");
    state = reduce(state, { kind: "seen", seen: { a: 2 } });
    expect(newestUnread(state, "brew")).toEqual({ tab: "b", message: 1 });
    state = reduce(state, { kind: "seen", seen: { b: 5 } });
    expect(newestUnread(state, "brew")).toBeNull();
  });

  it("opens a bot on what needs the owner, then on the newest reply not seen, then where they left it", () => {
    const quiet = reduce(snapshot([tab("a"), tab("b"), tab("c")], [message(1, "a"), message(2, "b"), message(3, "c")]), { kind: "seen", seen: { a: 1, b: 2, c: 3 } });
    expect(landing(quiet, "brew")).toBeNull();
    let state = reduce(quiet, { kind: "frame", frame: { t: "event", seq: 2, kind: "message", message: message(4, "b") } });
    state = reduce(state, { kind: "frame", frame: { t: "event", seq: 3, kind: "message", message: message(5, "a") } });
    expect(landing(state, "brew")).toEqual({ tab: "a", message: 5 });
    expect(landing(reduce(state, { kind: "seen", seen: { a: 5 } }), "brew")).toEqual({ tab: "b", message: 4 });
    state = reduce(state, { kind: "frame", frame: { t: "event", seq: 4, kind: "inbox", unread: 1, needs: [{ id: 9, bot: "brew", tab: "closed-run", kind: "question" }] } });
    expect(landing(state, "brew")).toEqual({ tab: "closed-run", message: 9 });
    expect(newestUnread(state, "brew")).toEqual({ tab: "a", message: 5 });
    expect(landing(state, "seo")).toBeNull();
  });

  it("keeps the bots where the owner put them, whatever they do, and a new one below the rest", () => {
    const bot = (id: string) => ({ id, name: id, state: "ready", online: true }) as BotView;
    const ids = (state: State) => state.bots.map((b) => b.id);
    let state: State = { ...EMPTY, bots: ["a", "b", "c"].map(bot) };
    state = reduce(state, { kind: "order", bots: ["c", "a", "b"] });
    expect(ids(state)).toEqual(["c", "a", "b"]);
    state = reduce(state, { kind: "frame", frame: { t: "event", seq: 2, kind: "bot", bot: { ...bot("b"), name: "0 renamed" } } });
    state = reduce(state, { kind: "frame", frame: { t: "event", seq: 3, kind: "bot", bot: bot("aa") } });
    expect(ids(state)).toEqual(["c", "a", "b", "aa"]);
    state = reduce(state, { kind: "frame", frame: { t: "event", seq: 4, kind: "order", bots: ["b", "gone", "c", "a"] } });
    expect(ids(state)).toEqual(["b", "c", "a", "aa"]);
  });

  it("says of a bot only what the owner should know, the most urgent first", () => {
    const brew = { id: "brew", name: "Brew", state: "ready", online: true } as BotView;
    const say = (state: State, bot: Partial<BotView> = {}, lost = false) => botStatus(state, { ...brew, ...bot }, lost);
    const quiet = reduce(snapshot([tab("a"), tab("b")], [message(1, "a"), message(2, "b")]), { kind: "seen", seen: { a: 1, b: 2 } });
    expect(say(quiet)).toBeNull();
    const replied = reduce(quiet, { kind: "frame", frame: { t: "event", seq: 2, kind: "message", message: message(3, "a") } });
    expect(say(replied)).toBeNull();
    const working = reduce(replied, { kind: "tab", tab: tab("b", { running: true }) });
    expect(say(working)).toEqual({ kind: "working", line: "Working…" });
    expect(say(working, { online: false, paused: true })).toEqual({ kind: "quiet", line: "Out of compute hours" });
    expect(say(working, { online: false, paused: true, alone: true })).toEqual({ kind: "needs", line: "Paused, waiting for you" });
    expect(say(working, { online: false, unreachable: true })).toEqual({ kind: "quiet", line: "Can’t reach it" });
    expect(say(working, { online: false, unreachable: true, waiting: 2 })).toEqual({ kind: "working", line: "Waiting its turn…" });
    expect(say(working, { online: false, queued: true })).toEqual({ kind: "working", line: "Waiting its turn…" });
    expect(say(quiet, { state: "making" })).toEqual({ kind: "working", line: "Setting up…" });
    expect(say(quiet, { state: "making", online: false, waiting: 3 })).toEqual({ kind: "working", line: "Waiting its turn…" });
    expect(say(quiet, { state: "making", online: false, paused: true })).toEqual({ kind: "quiet", line: "Out of compute hours" });
    expect(say(quiet, { online: false, unreachable: true })).toBeNull();
    const asked = { id: 9, bot: "brew", tab: "closed-run", kind: "question" as const };
    const waiting = (needs: Need[]) => reduce(working, { kind: "frame", frame: { t: "event", seq: 3, kind: "inbox", unread: needs.length, needs } });
    expect(say(waiting([asked]))).toEqual({ kind: "needs", line: "Has a question" });
    expect(say(waiting([asked, { ...asked, id: 8, kind: "approval" }]))).toEqual({ kind: "needs", line: "2 things need you" });
    expect(say(waiting([{ ...asked, bot: "seo" }]))).toEqual({ kind: "working", line: "Working…" });
    const told = waiting([{ ...asked, kind: "blocked" }]);
    expect(say(told)).toEqual({ kind: "needs", line: "Waiting for you" });
    expect(say(told, { online: false, paused: true })).toEqual({ kind: "needs", line: "Out of compute hours" });
    expect(say(told, { online: false, paused: true, alone: true })).toEqual({ kind: "needs", line: "Waiting for you" });
    expect(say(told, { online: false, waiting: 3 })).toEqual({ kind: "needs", line: "Waiting for you" });
    expect(say(quiet, { state: "failed" })).toEqual({ kind: "needs", line: "Setup failed" });

    const turn = (tab: string, over: Partial<TurnView> = {}): Parameters<typeof reduce>[1] => ({ kind: "frame", frame: { t: "event", seq: 3, kind: "turn", turn: { id: `c:${tab}`, bot: "brew", tab, state: "started", steps: [], ...over } } });
    const reconnecting = { kind: "quiet", line: "Reconnecting…" };
    const begun = reduce(working, turn("b", { stalled: "unreachable" }));
    expect(say(begun)).toEqual(reconnecting);
    expect(say(reduce(begun, turn("a")))).toEqual({ kind: "working", line: "Working…" });
    expect(say(reduce(begun, turn("b", { stalled: "busy" })))).toEqual({ kind: "working", line: "Working…" });
    expect(say(reduce(working, turn("b")), { online: false }, true)).toEqual(reconnecting);
    expect(say(reduce(working, turn("b", { state: "queued" })), { online: false }, true)).toEqual({ kind: "working", line: "Working…" });
    expect(say(begun, { online: false, unreachable: true }, true)).toEqual({ kind: "quiet", line: "Can’t reach it" });
  });

  it("knows which messages the running turn has not read: none while nothing runs, nor once they are read", () => {
    const at = (state: State, id: string, over: Partial<TurnView>) => reduce(state, { kind: "frame", frame: { t: "event", seq: 2, kind: "turn", turn: { id, bot: "brew", tab: "a", state: "queued", steps: [], ...over } } });
    const unread = (state: State, id: string) => [...unreadBy(state, id).keys()];
    const quiet = snapshot([tab("a"), tab("b")], []);
    const waiting = at(at(quiet, "c:1", {}), "c:2", {});
    expect(unread(waiting, "a")).toEqual([]);
    const running = at(at(waiting, "c:1", { state: "started" }), "c:3", { tab: "b" });
    expect(unread(running, "a")).toEqual(["c:2"]);
    expect(unread(running, "b")).toEqual([]);
    expect(unread(at(running, "c:2", { state: "finished" }), "a")).toEqual([]);
    expect(unread(at(running, "c:1", { state: "started", stopping: true }), "a")).toEqual([]);
    expect(unread(at(at(quiet, "own:1", { state: "started" }), "c:4", { state: "sent" }), "a")).toEqual(["c:4"]);
    expect(unreadBy(at(running, "c:2", { sendNow: true }), "a").get("c:2")?.sendNow).toBe(true);
  });

  it("drops a message that a Stop took back, and only that one", () => {
    const unsent = (state: State, message: MessageView) => reduce(state, { kind: "frame", frame: { t: "event", seq: 9, kind: "unsent", message, by: "s1" } });
    const state = snapshot([tab("a"), tab("b")], [message(1, "a", { role: "owner" }), message(2, "a", { role: "owner" })]);
    const after = unsent(state, message(2, "a", { role: "owner" }));
    expect(after.messages.a!.map((m) => m.id)).toEqual([1]);
    expect(after.seq).toBe(9);
    expect(unsent(state, message(3, "b", { role: "owner" })).messages.b).toBeUndefined();
  });

  it("marks a tab that needs the owner, then one that runs, waits, or said something the owner has not seen", () => {
    let state = snapshot([tab("q", { running: true }), tab("r", { running: true }), tab("w", { queued: true }), tab("u"), tab("s"), tab("elsewhere")], [message(5, "u"), message(6, "s"), message(7, "s", { role: "owner" }), message(8, "elsewhere")]);
    state = reduce(state, { kind: "seen", seen: { s: 7, u: 1 } });
    state = reduce(state, { kind: "frame", frame: { t: "event", seq: 2, kind: "inbox", unread: 1, needs: [{ id: 4, bot: "brew", tab: "q", kind: "question" }] } });
    expect(state.tabs.map((t) => markOf(state, t))).toEqual(["needs", "running", "queued", "unread", null, null]);
    state = reduce(state, { kind: "frame", frame: { t: "event", seq: 2, kind: "message", message: message(9, "s", { role: "owner" }) } });
    expect(markOf(state, state.tabs[4]!)).toBeNull();
    state = reduce(state, { kind: "frame", frame: { t: "event", seq: 3, kind: "message", message: message(10, "s") } });
    expect(markOf(state, state.tabs[4]!)).toBe("unread");
  });

  it("clears only the replies another window actually saw, even when reads arrive out of order", () => {
    const a = tab("a");
    const b = tab("b");
    let state = snapshot([a, b], [message(1, "a"), message(2, "b"), message(3, "a"), message(4, "b")]);
    state = reduce(state, { kind: "seen", seen: { a: 1, b: 2 } });
    expect(markOf(state, a)).toBe("unread");
    state = reduce(state, { kind: "seen", seen: { a: 3 } });
    expect(markOf(state, a)).toBeNull();
    expect(markOf(state, b)).toBe("unread");
    expect(reduce(state, { kind: "seen", seen: { a: 1 } })).toBe(state);
    expect(reduce(state, { kind: "seen", seen: { a: 3 } })).toBe(state);
  });

  it("keeps a read that arrives before the cache and the matching reply", () => {
    const a = tab("a");
    const cached = snapshot([a, tab("b")], [message(1, "a"), message(2, "b")]);
    const opening = reduce(EMPTY, { kind: "seen", seen: { a: 3 } });
    let state = reduce(opening, { kind: "restore", state: { ...stored(cached), seen: { a: 1, b: 2 } } });
    expect(state.seen).toEqual({ a: 3, b: 2 });
    state = reduce(state, { kind: "frame", frame: { t: "event", seq: 2, kind: "message", message: message(3, "a") } });
    expect(markOf(state, a)).toBeNull();
    state = reduce(state, { kind: "frame", frame: { t: "event", seq: 3, kind: "message", message: message(4, "a") } });
    expect(markOf(state, a)).toBe("unread");
  });

  it("updates a tab from its event, and forgets a deleted bot's tabs and their messages", () => {
    let state = snapshot([tab("main:brew", { main: true })], [message(1, "main:brew")]);
    state = reduce(state, { kind: "tab", tab: tab("a") });
    state = reduce(state, { kind: "frame", frame: { t: "event", seq: 2, kind: "tab", tab: tab("a", { title: "Login", closedAt: 9 }) } });
    expect(state.tabs.map((t) => [t.id, t.title, t.closedAt])).toEqual([
      ["main:brew", "main:brew", null],
      ["a", "Login", 9],
    ]);
    state = reduce(state, { kind: "frame", frame: { t: "event", seq: 3, kind: "gone", id: "brew" } });
    expect([state.tabs, state.messages, state.bots]).toEqual([[], {}, []]);
  });

  it("takes only the tab bar, unsent messages and reads from a state kept in an older shape", () => {
    const pending = { clientId: "m1", bot: "brew", tab: "a", text: "hi", attachments: [], at: 0, failed: null };
    const layouts = { brew: { open: ["a"], active: "a" } };
    const old = { ...EMPTY, seq: 4, layouts, pending: [pending], tabs: [tab("a")], messages: { a: [message(1, "a")] } } as unknown as SavedState;
    expect(reduce(EMPTY, { kind: "restore", state: { ...old, seen: { a: 1 } } })).toEqual({ ...EMPTY, layouts, seen: { a: 1 }, pending: [pending] });
  });

  it("still has what waits to be sent, and what was refused, once the app is opened again", () => {
    const waits = { clientId: "m1", bot: "brew", tab: "a", text: "written offline", attachments: [], at: 0, failed: null };
    const refused = { ...waits, clientId: "m2", failed: "That tab is closed; reopen it to write in it." };
    const kept = stored({ ...snapshot([tab("a")], []), pending: [waits, refused] });
    expect(reduce(EMPTY, { kind: "restore", state: kept }).pending).toEqual([waits, refused]);
  });

  it("requests a snapshot for cached bots missing their avatar seeds without dropping local tabs", () => {
    const saved: State = { ...snapshot([tab("a")], []), account: "eve" };
    expect(reduce(EMPTY, { kind: "restore", state: stored(saved) }).seq).toBe(1);
    delete (saved.bots[0] as Partial<typeof saved.bots[number]>).avatarSeed;
    const restored = reduce(EMPTY, { kind: "restore", state: stored(saved) });
    expect(restored.seq).toBeNull();
    expect(restored.tabs).toEqual(saved.tabs);
  });
});

describe("what the owner saw on another device", () => {
  const unread = (state: State) => markOf(state, state.tabs[0]!) === "unread";
  const heard = (state: State, frame: ServerFrame) => reduce(state, { kind: "frame", frame });
  const reply: ServerFrame = { t: "event", seq: 3, kind: "message", message: message(5, "a", { outcome: { kind: "done" } }) };

  it("is no longer new here", () => {
    const state = heard(reduce(snapshot([tab("a")], [message(4, "a")]), { kind: "seen", seen: { a: 4 } }), reply);
    expect(unread(state)).toBe(true);
    const elsewhere = heard(state, { t: "event", seq: 4, kind: "tab", tab: tab("a", { seen: 5 }) });
    expect(unread(elsewhere)).toBe(false);
    expect(unread(heard(elsewhere, { t: "event", seq: 5, kind: "tab", tab: tab("a", { seen: 4 }) }))).toBe(false);
  });

  it("shows a device that was never on the chat what came after", () => {
    const state = snapshot([tab("a", { seen: 4 })], [message(4, "a"), message(5, "a", { outcome: { kind: "done" } })]);
    expect(unread(state)).toBe(true);
    expect(unread(snapshot([tab("a")], [message(5, "a")]))).toBe(false);
  });
});

describe("streamed replies", () => {
  const route = { bot: "brew", tab: "main:brew", turn: "t1" };
  const started = { id: route.turn, bot: route.bot, tab: route.tab, state: "started" as const, steps: [] };
  const text = { kind: "text" as const, text: "I’ll check the repo." };
  const tool = { kind: "tool" as const, id: "read", name: "Read", summary: "README.md" };
  const send = (state: State, frame: ServerFrame) => reduce(state, { kind: "frame", frame });
  const initial = send(EMPTY, { t: "event", seq: 1, kind: "turn", turn: started });
  const reply = (state: State) => {
    const { steps, draft } = state.live[route.turn]!;
    return { steps, draft };
  };

  it("refreshes missed progress on reconnect without replaying tools or discarding loaded messages", () => {
    const before = send(initial, { t: "step", ...route, steps: [tool] });
    const steps = [{ ...tool, failed: false }, { ...tool, id: "second", failed: null }];
    const after = send(before, { t: "ready", seq: 1, turns: [{ ...started, startedAt: 1234, steps }] });
    expect(reply(after)).toEqual({ steps, draft: "" });
    expect(after.live.t1!.turn.startedAt).toBe(1234);
    expect(after.messages).toBe(before.messages);
  });

  it("moves narration into the process once, including when a buffered delta lands after the tool", () => {
    const writing = send(initial, { t: "delta", ...route, text: "I’ll" });
    expect(reply(writing)).toEqual({ steps: [], draft: "I’ll" });
    const running = send(writing, { t: "step", ...route, steps: [text, tool] });
    const steps = [text, { ...tool, failed: null }];
    expect(reply(running)).toEqual({ steps, draft: "" });
    const late = send(running, { t: "delta", ...route, text: text.text });
    expect(reply(late)).toEqual({ steps, draft: "" });
    const done = send(late, { t: "step", ...route, steps: [{ kind: "result", id: tool.id, failed: false, text: "" }] });
    const answer = send(done, { t: "delta", ...route, text: "查完了" });
    expect(reply(answer)).toEqual({ steps: [text, { ...tool, failed: false }], draft: "查完了" });
    const settled = send(answer, { t: "step", ...route, steps: [{ kind: "text", text: "查完了。" }] });
    expect(reply(settled)).toEqual({ steps: [...reply(answer).steps, { kind: "text", text: "查完了。" }], draft: "" });
  });

  it("keeps every word of an answer whose step was clipped, however late its draft arrives", () => {
    const answer = "字".repeat(TEXT_LIMIT + 100);
    const clipped = { ...text, text: cut(answer, TEXT_LIMIT) };
    const running = { ...tool, failed: null };
    for (const drafted of [answer.slice(0, 50), answer.slice(0, TEXT_LIMIT + 20), answer]) {
      const writing = send(initial, { t: "delta", ...route, text: drafted });
      const settled = send(writing, { t: "step", ...route, steps: [clipped] });
      expect(reply(send(settled, { t: "delta", ...route, text: answer }))).toEqual({ steps: [{ ...text, text: answer }], draft: "" });
      const worked = send(settled, { t: "step", ...route, steps: [tool] });
      expect(reply(send(worked, { t: "delta", ...route, text: answer }))).toEqual({ steps: [{ ...text, text: answer }, running], draft: "" });
    }
  });

  it("preserves consecutive text blocks, replaces a partial draft, and clears it on stop", () => {
    const first = send(initial, { t: "step", ...route, steps: [text] });
    const partial = send(first, { t: "delta", ...route, text: "Draft" });
    const replacement = send(partial, { t: "delta", ...route, text: "Answer" });
    expect(reply(replacement)).toEqual({ steps: [text], draft: "Answer" });
    const stopped = send(replacement, { t: "event", seq: 2, kind: "turn", turn: { ...started, state: "finished" } });
    expect(stopped.live).toEqual({});
  });
});

describe("a reload", () => {
  it("keeps a turn still waiting or running from the saved state, without its draft, until the catch-up finishes it", () => {
    const running = { id: "t1", bot: "brew", tab: "main:brew", state: "started" as const, steps: [] };
    const waiting = { id: "t2", bot: "brew", tab: "b", state: "queued" as const, steps: [] };
    let saved = snapshot([tab("main:brew", { main: true }), tab("b")], []);
    for (const turn of [running, waiting]) saved = reduce(saved, { kind: "frame", frame: { t: "event", seq: 2, kind: "turn", turn } });
    saved = reduce(saved, { kind: "frame", frame: { t: "delta", turn: "t1", bot: "brew", tab: "main:brew", text: "half a sent" } });
    expect(saved.live.t1!.draft).toBe("half a sent");
    const restored = reduce(EMPTY, { kind: "restore", state: stored(saved) });
    expect(Object.keys(restored.live)).toEqual(["t1", "t2"]);
    expect(restored.live.t1!.draft).toBe("");
    const caughtUp = reduce(restored, { kind: "frame", frame: { t: "event", seq: 3, kind: "turn", turn: { ...waiting, state: "finished" } } });
    expect(Object.keys(caughtUp.live)).toEqual(["t1"]);
  });
});

describe("frames a newer Desk sends", () => {
  it("records each scope's last info event, and keeps the state for a frame it does not know", () => {
    const state = snapshot([tab("main:brew", { main: true })], []);
    const told = reduce(state, { kind: "frame", frame: { t: "event", seq: 7, kind: "info", bot: "brew", rev: 3 } });
    expect(told.infoSeq).toEqual({ brew: 7 });
    expect(told.seq).toBe(7);
    const unknown = { t: "presence", bot: "brew", presence: "awake" } as unknown as ServerFrame;
    expect(reduce(told, { kind: "frame", frame: unknown })).toBe(told);
  });

  it("knows the owner's computers as the Desk last said, and none from before", () => {
    const mac = { id: "m1", name: "Studio", lends: ["network" as const], here: true, seenAt: 5 };
    const state = snapshot([tab("main:brew", { main: true })], []);
    expect(state.computers).toEqual([]);
    const told = reduce(state, { kind: "frame", frame: { t: "computers", computers: [mac] } });
    expect(told.computers).toEqual([mac]);
    expect(reduce(told, { kind: "frame", frame: { t: "ready", seq: 2, computers: [{ ...mac, here: false }] } }).computers).toEqual([{ ...mac, here: false }]);
    expect(reduce(EMPTY, { kind: "restore", state: stored(told) }).computers).toEqual([]);
  });

  it("keeps each agent's models per bot, and replaces only the agent a catalog names", () => {
    const opus = { value: "opus", name: "Opus", description: "", efforts: [] };
    const gpt = { value: "gpt-5.5", name: "GPT-5.5", description: "", efforts: ["low"] };
    const state = snapshot([tab("main:brew", { main: true })], []);
    const withClaude = reduce(state, { kind: "frame", frame: { t: "event", seq: 2, kind: "catalog", bot: "brew", harness: "claude", models: [opus] } });
    const withBoth = reduce(withClaude, { kind: "frame", frame: { t: "event", seq: 3, kind: "catalog", bot: "brew", harness: "codex", models: [gpt] } });
    expect(withBoth.catalogs).toEqual({ brew: { claude: [opus], codex: [gpt] } });
    expect(reduce(withBoth, { kind: "frame", frame: { t: "event", seq: 4, kind: "catalog", bot: "brew", harness: "codex", models: [] } }).catalogs).toEqual({ brew: { claude: [opus], codex: [] } });
  });
});

describe("the info column's history", () => {
  const version = (id: number, kind: Version["kind"], key = "", extra: Partial<Version> = {}): Version => ({ id, kind, key, version: 1, at: 0, removed: false, undoes: null, author: "user", ...extra });

  it("offers Undo only on each setting's newest version", () => {
    expect([...latestVersions([version(5, "profile"), version(4, "skill", "a"), version(3, "profile"), version(2, "skill", "b"), version(1, "skill", "a")])]).toEqual([5, 4, 2]);
  });

  it("names what each version did", () => {
    expect(describe_(version(1, "skill", "weekly", { removed: true }))).toBe("Removed skill weekly");
    expect(describe_(version(2, "profile", "", { roleOnly: true, undoes: 1 }))).toBe("Undid a change to role");
    expect(describe_(version(3, "profile"))).toBe("Changed profile");
  });

  it("pairs the activity title with a predicate without naming the author", () => {
    expect(activitySummary(version(1, "automation", "ingest", { author: "bot", rule: true, added: true, automationTitle: "Triage" })))
      .toEqual({ kind: "Trigger", title: "Triage", detail: "was added" });
    expect(activitySummary(version(2, "automation", "weekly", { author: "user", toggle: { enabled: false, name: "Weekly report" } })))
      .toEqual({ kind: "Routine", title: "Weekly report", detail: "was paused" });
    expect(activitySummary(version(3, "memory", "context", { author: "bot", memoryTitle: "Team", removed: true })))
      .toEqual({ kind: "Memory", title: "Team", detail: "was removed" });
    expect(activitySummary(version(4, "profile", "", { roleOnly: true })))
      .toEqual({ kind: "Role", title: "Role", detail: "was edited" });
    expect(activitySummary(version(5, "skill", "weekly", { undoes: 4, removed: true })))
      .toEqual({ kind: "Skill", title: "weekly", detail: "was reverted" });
  });

  it("splits each version into a verb and what it touched, for the activity timeline", () => {
    expect(change(version(1, "memory", "tone", { added: true, memoryTitle: "Writing style" }))).toEqual({ verb: "added", what: "memory “Writing style”" });
    expect(change(version(1, "skill", "weekly", { added: true }))).toEqual({ verb: "added", what: "skill weekly" });
    expect(change(version(2, "automation", "triage", { rule: true, removed: true }))).toEqual({ verb: "removed", what: "trigger triage" });
    expect(change(version(3, "profile", "", { roleOnly: true, undoes: 1 }))).toEqual({ verb: "undid a change to", what: "role" });
    expect(change(version(4, "role"))).toEqual({ verb: "changed", what: "role" });
  });
});

describe("a bot's info sections", () => {
  const settings = (extra: Partial<Settings>): Settings => ({ scope: "brew", rev: 1, synced: true, detail: null, items: [], history: [], runs: [], ...extra });
  const ability = (name: string, installed: string | null, uses: string[]): AbilityView =>
    ({ id: name.toLowerCase(), name, summary: "", installed, latest: "3", needs: [], actions: [], skills: [], uses: uses.map((use) => ({ use, invoke: null })), config: null, setup: null }) as AbilityView;

  it("credits only skills from installed abilities", () => {
    const info = settings({ abilities: [ability("Coding", "3", ["./skills/eng"]), ability("Writing", null, ["./skills/draft"])] });
    expect(abilityUses(info)).toEqual([{ use: "./skills/eng", invoke: null, ability: "Coding" }]);
    expect(abilityUses(settings({}))).toEqual([]);
  });
});

describe("a tab's conversation", () => {
  const message = (id: number, role: MessageView["role"]): MessageView => ({ id, bot: "brew", tab: "main:brew", role, text: "", turn: null, outcome: null, clientId: null, attachments: [], card: null, process: null, at: 0 });

  it("has not started while the tab holds only the Desk's notes", () => {
    expect(conversationStarted([])).toBe(false);
    expect(conversationStarted([message(1, "note")])).toBe(false);
  });

  it("has started once the owner or the bot said something", () => {
    expect(conversationStarted([message(1, "note"), message(2, "owner")])).toBe(true);
    expect(conversationStarted([message(1, "bot")])).toBe(true);
  });
});

it("persists reads separately from the chat and skips live updates", () => {
  const live = { ...EMPTY, live: {} };
  expect(cacheChanges(null, live)).toEqual({ chat: true, seen: true });
  expect(cacheChanges(EMPTY, live)).toEqual({ chat: false, seen: false });
  expect(cacheChanges(EMPTY, { ...live, seq: 1 })).toEqual({ chat: true, seen: false });
  expect(cacheChanges(EMPTY, { ...live, pending: [...live.pending] })).toEqual({ chat: true, seen: false });
  expect(cacheChanges(EMPTY, { ...live, seen: { main: 4 } })).toEqual({ chat: false, seen: true });
});

it("keeps a refused message until the owner deletes it, and leaves the others alone", () => {
  const unsent = (clientId: string) => ({ clientId, bot: "brew", tab: "main", text: clientId, attachments: [], at: 0, failed: null });
  const both = ["long", "short"].reduce<State>((state, id) => reduce(state, { kind: "pending", pending: unsent(id) }), EMPTY);
  const refused = reduce(both, { kind: "frame", frame: { t: "refused", clientId: "long", reason: "This message is too long. Send it as a file." } });
  expect(refused.pending.map((p) => [p.clientId, p.failed])).toEqual([["long", "This message is too long. Send it as a file."], ["short", null]]);
  expect(reduce(refused, { kind: "discard", clientId: "long" }).pending.map((p) => p.clientId)).toEqual(["short"]);
});
