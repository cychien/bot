// The client's state as frames arrive: messages per tab, the tab bar's marks, and a cache saved before tabs.
import { describe, expect, it } from "vitest";
import type { MessageView, ServerFrame, TabView } from "../src/clientwire";
import type { AbilityView } from "../src/abilities";
import type { Settings, Version } from "../src/config";
import { sectionCounts } from "../web/src/counts";
import { change, describe as describe_, latestVersions } from "../web/src/history";
import { EMPTY, cacheChanged, type State, closedTabs, conversationStarted, markOf, openTabs, reduce, runningCount } from "../web/src/store";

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
  reduce(EMPTY, { kind: "frame", frame: { t: "snapshot", seq: 1, bots: [{ id: "brew", name: "brew", online: true, state: "ready", paused: false, job: null, model: null, efforts: {}, harness: "claude", harnesses: ["claude"], provider: "sprites", avatar: null }], tabs, messages, turns: [], commands: {}, models: {} } });

describe("tabs in the client", () => {
  it("keeps each tab's messages apart, and lists open tabs Main first and closed ones last closed first", () => {
    const state = snapshot(
      [tab("a"), tab("main:brew", { main: true, title: "Main" }), tab("old", { closedAt: 5 }), tab("older", { closedAt: 2 }), tab("b", { running: true })],
      [message(1, "main:brew"), message(2, "a"), message(3, "a")],
    );
    expect(Object.fromEntries(Object.entries(state.messages).map(([k, v]) => [k, v.map((m) => m.id)]))).toEqual({ "main:brew": [1], a: [2, 3] });
    expect(openTabs(state, "brew").map((t) => t.id)).toEqual(["main:brew", "a", "b"]);
    expect(closedTabs(state, "brew").map((t) => t.id)).toEqual(["old", "older"]);
    expect(runningCount(state, "brew")).toBe(1);
  });

  it("marks a tab that asks something, then one that runs, waits, or said something the owner has not seen", () => {
    const question = message(4, "q", { role: "card", card: { id: "q:1", ability: "bucky", card: "question", data: { question: "?" }, state: "open", outcome: null } });
    let state = snapshot([tab("q", { running: true }), tab("r", { running: true }), tab("w", { queued: true }), tab("u"), tab("s")], [question, message(5, "u"), message(6, "s"), message(7, "s", { role: "owner" })]);
    state = reduce(state, { kind: "seen", tab: "s" });
    expect(state.tabs.map((t) => markOf(state, t))).toEqual(["question", "running", "queued", "unread", null]);
    state = reduce(state, { kind: "frame", frame: { t: "event", seq: 2, kind: "message", message: message(8, "s", { role: "owner" }) } });
    expect(markOf(state, state.tabs[4]!)).toBeNull();
    state = reduce(state, { kind: "frame", frame: { t: "event", seq: 3, kind: "message", message: message(9, "s") } });
    expect(markOf(state, state.tabs[4]!)).toBe("unread");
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

  it("drops a state saved before tabs, which keyed messages by bot, and waits for the snapshot", () => {
    const old = { ...EMPTY, seq: 4, messages: { brew: [message(1, "brew")] } } as unknown as State;
    delete (old as Partial<State>).tabs;
    expect(reduce(EMPTY, { kind: "restore", state: old })).toBe(EMPTY);
  });

  it("drops a state saved before each agent's models were kept, which events alone never fill, and keeps a newer one", () => {
    const old = { ...EMPTY, seq: 4, tabs: [tab("main:brew", { main: true })] } as unknown as State;
    delete (old as Partial<State>).catalogs;
    expect(reduce(EMPTY, { kind: "restore", state: old })).toBe(EMPTY);
    expect(reduce(EMPTY, { kind: "restore", state: { ...old, catalogs: { brew: { codex: [] } } } }).catalogs).toEqual({ brew: { codex: [] } });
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
    const restored = reduce(EMPTY, { kind: "restore", state: saved });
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
    expect([...latestVersions([version(5, "soul"), version(4, "skill", "a"), version(3, "soul"), version(2, "skill", "b"), version(1, "skill", "a")])]).toEqual([5, 4, 2]);
  });

  it("names what each version did", () => {
    expect(describe_(version(1, "skill", "weekly", { removed: true }))).toBe("Removed skill weekly");
    expect(describe_(version(2, "soul", "", { undoes: 1 }))).toBe("Undid a change to soul");
    expect(describe_(version(3, "profile"))).toBe("Changed profile");
  });

  it("splits each version into a verb and what it touched, for the activity timeline", () => {
    expect(change(version(1, "skill", "weekly", { added: true }))).toEqual({ verb: "added", what: "skill weekly" });
    expect(change(version(2, "automation", "triage", { rule: true, removed: true }))).toEqual({ verb: "removed", what: "rule triage" });
    expect(change(version(3, "soul", "", { undoes: 1 }))).toEqual({ verb: "undid a change to", what: "soul" });
    expect(change(version(4, "instructions"))).toEqual({ verb: "changed", what: "instructions" });
  });
});

describe("a bot's info sections", () => {
  const settings = (extra: Partial<Settings>): Settings => ({ scope: "brew", rev: 1, synced: true, detail: null, items: [], history: [], runs: [], ...extra });
  const ability = (name: string, installed: string | null, uses: string[]): AbilityView =>
    ({ id: name.toLowerCase(), name, summary: "", installed, latest: "3", needs: [], actions: [], skills: [], uses: uses.map((use) => ({ use, invoke: null })), config: null, setup: null }) as AbilityView;

  it("counts automations, connections, and skills, crediting installed abilities' skills", () => {
    const info = settings({
      items: [
        { kind: "skill", key: "threat-model", body: { description: "", files: [] } },
        { kind: "skill", key: "secret-scan", body: { description: "", files: [] } },
        { kind: "automation", key: "digest", body: { title: "Digest", prompt: "", trigger: { on: "schedule", cron: "0 9 * * 1", timezone: "Asia/Taipei" }, conversation: "new", harness: null, model: null, effort: null, enabled: true } },
        { kind: "soul", key: "", body: { text: "Calm." } },
      ],
      connections: [{ id: "c1", provider: "github", label: "acme", canAsk: [] }],
      abilities: [ability("Coding", "3", ["./skills/eng"]), ability("Writing", null, ["./skills/draft"])],
    });
    expect(sectionCounts(info)).toEqual({ automations: 1, connections: 1, skills: 3 });
  });

  it("counts nothing for a bot with no settings yet", () => {
    expect(sectionCounts(settings({}))).toEqual({ automations: 0, connections: 0, skills: 0 });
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

it("skips IndexedDB for live updates without skipping the durable event or a pending send", () => {
  const live = { ...EMPTY, live: {} };
  expect(cacheChanged(null, live)).toBe(true);
  expect(cacheChanged(EMPTY, live)).toBe(false);
  expect(cacheChanged(EMPTY, { ...live, seq: 1 })).toBe(true);
  expect(cacheChanged(EMPTY, { ...live, pending: [...live.pending] })).toBe(true);
  expect(cacheChanged(EMPTY, { ...live, seen: { main: 4 } })).toBe(true);
});
