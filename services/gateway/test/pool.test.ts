// The pool's pure rules (A26): how many of an account's bots run at once, where a new bot goes, one decider for slots,
// sleep from the Desk's reports.
import { describe, expect, it } from "vitest";
import type { AccountId, BotId } from "../src/identity";
import type { Listed, LivenessReport, Occupancy } from "../src/machine";
import {
  type CellLoad,
  type CellSettings,
  type CellState,
  DEFAULT_SETTINGS,
  HELLO_MS,
  MOVE_AFTER_MS,
  type Resident,
  SETTLE_MS,
  SOUND_ASLEEP_MS,
  admit,
  advanced,
  alerts,
  keepsAwake,
  left,
  moved,
  movesAt,
  mute,
  newResident,
  occupied,
  paidFrom,
  paidUntil,
  place,
  reconcile,
  reconcileEveryMs,
  refused,
  reported,
  settingsProblems,
  shared,
  sleepsAt,
  sparesToMake,
  standing,
  room,
  standingChangesAt,
  startMove,
  stillSlow,
  storedSettings,
  suspended,
  takesBots,
  toMove,
  toSuspend,
  unlined,
  usualWake,
  victim,
  visitsOver,
  waitingForCell,
  woken,
} from "../src/pool";

const SLEEP = DEFAULT_SETTINGS.sleep;
const OPEN: CellSettings = { reserve: 0, spares: 0, state: "open" };
const upTo = (bots: number) => () => bots;
/** Large enough that one account's share never binds, for the specs about the cell's own slots. */
const SHARE = upTo(10);
const T = 1_000_000;
const M = 60_000;

function load(cell: string, over: Partial<CellLoad> = {}): CellLoad {
  return { provider: "sprites", cell, settings: { ...OPEN }, slots: 2, free: 1, bots: 1, accountBots: 0, spares: 0, running: 1, runningLimit: 2, waiting: 0, stillSlow: 0, ...over };
}

function resident(machine: string, over: Partial<Resident> = {}, account = "owner"): Resident {
  return { ...newResident(machine, { account: account as AccountId, bot: machine as BotId }, 0), ...over };
}

function cell(residents: Resident[], limit = 2, settings: CellSettings = OPEN): CellState {
  return { settings, residents: new Map(residents.map((r) => [r.machine, r])), waiting: [], providerLimit: limit };
}

function idleReport(generation: number, seq = 1): LivenessReport {
  return { generation, seq, busy: [], interactedAt: null, workDueAt: null };
}

const busyReport = (generation: number): LivenessReport => ({ ...idleReport(generation), busy: ["turn"] });
/** What the provider lists: `names` run, and have since before anything the pool did. */
const lists = (names: string[], runningLimit = 2, over: Partial<Listed> = {}): Occupancy => ({
  machines: new Map(names.map((name) => [name, { running: true, startedAt: 0, changedAt: 0, pages: [], ...over }])),
  running: names.length,
  runningLimit,
});
const phases = (s: CellState) => Object.fromEntries([...s.residents.values()].map((r) => [r.machine, `${r.phase}/${r.generation}`]));

describe("settings", () => {
  it("refuses negatives, a share under one bot and an alert share above 1", () => {
    expect(settingsProblems(DEFAULT_SETTINGS, [])).toEqual([]);
    const bad = {
      ...DEFAULT_SETTINGS,
      pool: { ...DEFAULT_SETTINGS.pool, alertAt: 1.5 },
      providers: { sprites: { perAccount: 0 } },
      sleep: { ...SLEEP, watchWindowMs: 30_000, prewakeMs: -1 },
    };
    expect(settingsProblems(bad, [{ cell: "bot-979", settings: { reserve: -1, spares: 1, state: "open" } }])).toEqual([
      "sleep.prewakeMs must be a number of 0 or more.",
      "bot-979.reserve must be a number of 0 or more.",
      "sprites: bots of one account running at once must be a whole number of 1 or more.",
      "The alert share must be at most 1.",
    ]);
  });

  it("shortens only the old default watch window and keeps explicit overrides", () => {
    expect(storedSettings({ sleep: { watchWindowMs: 90_000 } }).sleep.watchWindowMs).toBe(90_000);
    expect(storedSettings({ version: 2, sleep: { watchWindowMs: 300_000 } }).sleep.watchWindowMs).toBe(300_000);
  });

  it("reads settings stored before shares: the dropped numbers go, the new ones take their defaults", () => {
    const old = {
      pool: { freeSlotMargin: 2, standby: 1, alertAt: 0.8, linkedCap: 100 },
      sleep: { idleTimeoutMs: 20_000, watchWindowMs: 300_000, prewakeMs: 15_000 },
      cellDefaults: { runningLimit: 10, fillLine: 10, spares: 1, state: "open" },
    };
    expect(storedSettings(old)).toEqual({
      pool: { freeSlotMargin: 2, alertAt: 0.8 },
      sleep: { idleTimeoutMs: 20_000, watchWindowMs: 10_000, lingerMs: 60_000, prewakeMs: 15_000, slowWakeMs: 3_500 },
      providers: { sprites: { perAccount: 10 } },
      cellDefaults: { reserve: 2, spares: 1, state: "open" },
    });
  });
});

describe("the reserve", () => {
  const running = (m: string, over: Partial<Resident> = {}) => resident(m, { phase: "running", report: busyReport(0), ...over });

  it("goes to no bot, and first to what is no bot's", () => {
    const reserving = (residents: Resident[], limit: number, strays = 0): CellState => ({ ...cell(residents, limit, { ...OPEN, reserve: 2 }), strays });
    expect(room(reserving([resident("m1")], 10))).toBe(8);
    expect(room(reserving([running("m1"), running("spare", { owner: null })], 10, 1))).toBe(7);
    expect(room(reserving([running("m1")], 10, 5))).toBe(4);
    expect(room(reserving([running("m1"), running("m2")], 3))).toBe(-1);
    expect(room({ ...cell([resident("m1")]), providerLimit: undefined })).toBe(0);
  });

  it("holds a bot's wake that would need it, and lets a spare's first boot through", () => {
    const s = cell([running("m1"), resident("m2"), { ...resident("spare"), owner: null }], 2, { ...OPEN, reserve: 1 });
    expect(admit(s, "m2", "message", null, SLEEP, SHARE, T).admission).toEqual({ kind: "wait", ahead: 0, behind: "cell" });
    expect(admit(s, "spare", "create", null, SLEEP, SHARE, T).admission).toEqual({ kind: "go", generation: 1, evict: null });
  });
});

describe("placement", () => {
  it("keeps an account in the cell it has bots in, else takes the one with the most free, then the fewest bots", () => {
    const a = load("a", { slots: 4, free: 1 });
    const b = load("b", { slots: 4, free: 3 });
    expect(place([a, b])?.cell).toBe("b");
    expect(place([{ ...a, accountBots: 1 }, b])?.cell).toBe("a");
    expect(place([{ ...a, free: 3, bots: 9 }, { ...b, bots: 4 }])?.cell).toBe("b");
  });

  it("takes any number of bots while one of them could run, and is out of stock otherwise", () => {
    expect(takesBots(load("a", { free: 0, bots: 500 }))).toBe(true);
    expect(place([load("a", { free: 0, bots: 500 })])?.cell).toBe("a");
    expect(place([load("a", { slots: 0, free: 0 })])).toBe(null);
    expect(place([load("a", { settings: { ...OPEN, state: "draining" } })])).toBe(null);
  });

  it("keeps the spares a cell is set to, while it takes bots", () => {
    const one = { ...OPEN, spares: 1 };
    expect(sparesToMake(load("a", { settings: one }))).toBe(1);
    expect(sparesToMake(load("a", { settings: one, spares: 1 }))).toBe(0);
    expect(sparesToMake(load("a", { settings: { ...one, state: "draining" } }))).toBe(0);
    expect(sparesToMake(load("a", { settings: one, slots: 0 }))).toBe(0);
  });

  it("alerts at the share running, when bots wait for the cell, and when the reserve leaves them nothing", () => {
    const settings = DEFAULT_SETTINGS.pool;
    expect(alerts([load("a", { running: 6, runningLimit: 10 })], settings)).toEqual([]);
    expect(alerts([load("a", { running: 7, runningLimit: 10 })], settings)).toEqual(["a runs 7 of 10 machines (70%), at or above the 70% alert line."]);
    expect(alerts([load("a", { slots: 8, waiting: 2, running: 8, runningLimit: 10 })], settings)).toEqual([
      "a has 2 bots in line for one of its 8 slots. Ask the provider to raise its running limit, or register another cell.",
      "a runs 8 of 10 machines (80%), at or above the 70% alert line.",
    ]);
    expect(alerts([load("a", { slots: 0, running: 0, runningLimit: 2 })], settings)).toEqual(["a keeps all 2 of its slots in reserve, so no bot can run there."]);
  });
});

describe("standing", () => {
  it("is busy with work or no report, watched within the window or before due work, else idle", () => {
    expect(standing(null, SLEEP, T)).toBe("busy");
    expect(standing({ ...idleReport(1), busy: ["turn"] }, SLEEP, T)).toBe("busy");
    expect(standing({ ...idleReport(1), interactedAt: T - 9_999 }, SLEEP, T)).toBe("watched");
    expect(standing({ ...idleReport(1), interactedAt: T - 10_000 }, SLEEP, T)).toBe("idle");
    expect(standing({ ...idleReport(1), workDueAt: T + 15_000 }, SLEEP, T)).toBe("watched");
    expect(standing({ ...idleReport(1), workDueAt: T + 15_001 }, SLEEP, T)).toBe("idle");
  });

  it("lingers after an answer still in front, below a person's own activity and work", () => {
    expect(standing({ ...idleReport(1), answeredAt: T - 59_999 }, SLEEP, T)).toBe("lingering");
    expect(standing({ ...idleReport(1), answeredAt: T - 60_000 }, SLEEP, T)).toBe("idle");
    expect(standing({ ...idleReport(1), answeredAt: null }, SLEEP, T)).toBe("idle");
    expect(standing({ ...idleReport(1), answeredAt: T, interactedAt: T }, SLEEP, T)).toBe("watched");
    expect(standing({ ...busyReport(1), answeredAt: T }, SLEEP, T)).toBe("busy");
  });

  it("names when time alone changes the standing", () => {
    expect(standingChangesAt({ ...idleReport(1), interactedAt: T - 5_000, answeredAt: T - 1_000 }, SLEEP, T)).toBe(T + 5_000);
    expect(standingChangesAt({ ...idleReport(1), interactedAt: T - 5_000, answeredAt: T - 1_000 }, SLEEP, T + 5_000)).toBe(T + 59_000);
    expect(standingChangesAt({ ...idleReport(1), interactedAt: T - 5_000, workDueAt: T + 600_000 }, SLEEP, T)).toBe(T + 5_000);
    expect(standingChangesAt({ ...idleReport(1), workDueAt: T + 60_000 }, SLEEP, T)).toBe(T + 45_000);
    expect(standingChangesAt({ ...idleReport(1), busy: ["turn"] }, SLEEP, T)).toBe(null);
    expect(standingChangesAt(idleReport(1), SLEEP, T)).toBe(null);
  });
});

describe("the cell's slots, with a provider limit of 2 (A26)", () => {
  it("admits while a slot is free, and calls a running or waking machine already there", () => {
    let s = cell([resident("m1"), resident("m2"), resident("m3")]);
    const first = admit(s, "m1", "message", null, SLEEP, SHARE, T);
    expect(first.admission).toEqual({ kind: "go", generation: 1, evict: null });
    s = first.state;
    expect(admit(s, "m1", "intent", null, SLEEP, SHARE, T).admission).toEqual({ kind: "already" });
    s = admit(s, "m2", "message", null, SLEEP, SHARE, T).state;
    expect(occupied(s)).toBe(2);
    expect(phases(s)).toEqual({ m1: "waking/1", m2: "waking/1", m3: "asleep/0" });
  });

  it("never evicts a busy, watched, or unreported bot: the third wake waits, and keeps its place", () => {
    const s = cell([resident("m1", { phase: "running", generation: 1, report: { ...idleReport(1), busy: ["turn"] } }), resident("m2", { phase: "running", generation: 1, report: { ...idleReport(1), interactedAt: T } }), resident("m3")]);
    const waited = admit(s, "m3", "message", "s1", SLEEP, SHARE, T);
    expect(waited.admission).toEqual({ kind: "wait", ahead: 0, behind: "cell" });
    expect(waited.state.waiting).toEqual([{ machine: "m3", why: "message", warm: "s1", at: T }]);
    expect(admit(waited.state, "m3", "intent", null, SLEEP, SHARE, T + 5).state.waiting).toEqual([{ machine: "m3", why: "message", warm: "s1", at: T }]);
    expect(victim(s, SLEEP, T)).toBe(null);
  });

  it("puts a turn ahead of an intent in line, and moves an intent up when a turn comes for it", () => {
    const busy = { ...idleReport(1), busy: ["turn"] };
    let s = cell([resident("m1", { phase: "running", generation: 1, report: busy }), resident("m2", { phase: "running", generation: 1, report: busy }), resident("m3"), resident("m4"), resident("m5")]);
    s = admit(s, "m3", "intent", null, SLEEP, SHARE, T).state;
    s = admit(s, "m4", "intent", null, SLEEP, SHARE, T + 1).state;
    const turn = admit(s, "m5", "event", null, SLEEP, SHARE, T + 2);
    expect(turn.admission).toEqual({ kind: "wait", ahead: 0, behind: "cell" });
    const up = admit(turn.state, "m4", "message", null, SLEEP, SHARE, T + 3);
    expect(up.admission).toEqual({ kind: "wait", ahead: 1, behind: "cell" });
    expect(up.state.waiting.map((w) => `${w.machine}:${w.why}`)).toEqual(["m5:event", "m4:message", "m3:intent"]);
  });

  it("evicts the longest idle bot when no slot is free, and promises its slot to the waker at once", () => {
    const s = cell([
      resident("m1", { phase: "running", generation: 4, report: idleReport(4), idleSince: T - 5_000 }),
      resident("m2", { phase: "running", generation: 2, report: idleReport(2), idleSince: T - 9_000 }),
      resident("m3"),
    ]);
    const go = admit(s, "m3", "message", null, SLEEP, SHARE, T);
    expect(go.admission).toEqual({ kind: "go", generation: 1, evict: "m2" });
    expect(phases(go.state)).toEqual({ m1: "running/4", m2: "suspending/2", m3: "waking/1" });
    expect(admit(go.state, "m1", "message", null, SLEEP, SHARE, T).admission).toEqual({ kind: "already" });
  });

  it("frees a slot only when the suspend completes, and gives it to the head of the line", () => {
    const busy = { ...idleReport(1), busy: ["turn"] };
    let s = cell([resident("m1", { phase: "suspending", generation: 1 }), resident("m2", { phase: "running", generation: 1, report: busy }), resident("m3", { generation: 6 })]);
    const waited = admit(s, "m3", "message", null, SLEEP, SHARE, T);
    expect(waited.admission).toEqual({ kind: "wait", ahead: 0, behind: "cell" });
    const done = advanced(suspended(waited.state, "m1", T + 200), SHARE, T + 200);
    expect(done.admitted).toEqual([{ machine: "m3", generation: 7, why: "message", warm: null }]);
    expect(phases(done.state)).toEqual({ m1: "asleep/1", m2: "running/1", m3: "waking/7" });
    expect(done.state.waiting).toEqual([]);
    s = done.state;
    expect(admit(s, "m1", "message", null, SLEEP, SHARE, T + 300).admission).toEqual({ kind: "wait", ahead: 0, behind: "cell" });
  });

  it("gives a slot to the head of the line when a running machine leaves for good", () => {
    const busy = { ...idleReport(1), busy: ["turn"] };
    const s = cell([resident("m1", { phase: "running", generation: 1, report: busy }), resident("m2", { phase: "running", generation: 1, report: busy }), resident("m3", { generation: 6 })]);
    const waited = admit(s, "m3", "message", null, SLEEP, SHARE, T);
    expect(waited.admission).toEqual({ kind: "wait", ahead: 0, behind: "cell" });
    const done = advanced(left(waited.state, "m1"), SHARE, T + 100);
    expect(done.admitted).toEqual([{ machine: "m3", generation: 7, why: "message", warm: null }]);
    expect(phases(done.state)).toEqual({ m2: "running/1", m3: "waking/7" });
    expect(done.state.waiting).toEqual([]);
    expect(left(done.state, "gone")).toEqual(done.state);
  });

  it("lets a bot woken while it suspends wait behind its own suspend", () => {
    const s = cell([resident("m1", { phase: "suspending", generation: 3 }), resident("m2")]);
    const waited = admit(s, "m1", "message", null, SLEEP, SHARE, T);
    expect(waited.admission).toEqual({ kind: "wait", ahead: 0, behind: "cell" });
    expect(advanced(waited.state, SHARE, T + 100).admitted).toEqual([]);
    expect(advanced(suspended(waited.state, "m1", T + 100), SHARE, T + 100).admitted).toEqual([{ machine: "m1", generation: 4, why: "message", warm: null }]);
  });
});

describe("reports and sleep", () => {
  it("applies a report only for the current generation and a higher seq", () => {
    const s = cell([resident("m1", { phase: "waking", generation: 3 })]);
    expect(reported(s, "m1", idleReport(2), T)).toMatchObject({ dropped: true });
    const busy = reported(s, "m1", { ...idleReport(3, 5), busy: ["turn"] }, T);
    expect(busy.dropped).toBe(false);
    expect(phases(busy.state)).toEqual({ m1: "running/3" });
    expect(reported(busy.state, "m1", idleReport(3, 5), T).dropped).toBe(true);
    const idle = reported(busy.state, "m1", idleReport(3, 6), T + 10);
    expect(idle.dropped).toBe(false);
    expect(idle.state.residents.get("m1")!.idleSince).toBe(T + 10);
    expect(reported(idle.state, "m1", idleReport(3, 7), T + 20).state.residents.get("m1")!.idleSince).toBe(T + 10);
  });

  it("overlaps the watch and idle windows after a quick reply and protects new work", () => {
    const start = cell([resident("m1", { phase: "running", generation: 1, report: busyReport(1), since: T })]);
    const done = reported(start, "m1", { ...idleReport(1, 2), interactedAt: T }, T + 2_000).state;
    expect(toSuspend(done, SLEEP, 0, SHARE, T + 11_999)).toEqual([]);
    expect(toSuspend(done, SLEEP, 0, SHARE, T + 12_000)).toEqual(["m1"]);
    const more = reported(done, "m1", { ...busyReport(1), seq: 3 }, T + 9_000).state;
    expect(toSuspend(more, SLEEP, 0, SHARE, T + 60_000)).toEqual([]);
  });

  it("holds a lingering bot's lease, and lets it sleep as its linger time or the person's stay ends", () => {
    const start = cell([resident("m1", { phase: "running", generation: 1, report: busyReport(1), since: T - 9_000 })]);
    const answered = reported(start, "m1", { ...idleReport(1, 2), answeredAt: T }, T);
    expect(keepsAwake(answered.state.residents.get("m1")!, SLEEP, new Map(), T + 20_000)).toBe(true);
    expect(toSuspend(answered.state, SLEEP, 0, SHARE, T + 59_999)).toEqual([]);
    expect(toSuspend(answered.state, SLEEP, 0, SHARE, T + 60_000)).toEqual(["m1"]);
    const left = reported(answered.state, "m1", { ...idleReport(1, 3), answeredAt: null }, T + 20_000);
    expect(keepsAwake(left.state.residents.get("m1")!, SLEEP, new Map(), T + 20_000)).toBe(false);
    expect(toSuspend(left.state, SLEEP, 0, SHARE, T + 20_000)).toEqual(["m1"]);
  });

  it("gives up a lingering bot's slot to a need, after every idle one's", () => {
    const lingering = { ...idleReport(1), answeredAt: T - 20_000 };
    const s = cell([
      resident("m1", { phase: "running", generation: 1, report: lingering, idleSince: T - 20_000 }),
      resident("m2", { phase: "running", generation: 1, report: idleReport(1), idleSince: T - 1_000 }),
      resident("m3", {}, "other"),
      resident("m4", {}, "other"),
    ]);
    expect(toSuspend(s, SLEEP, 1, SHARE, T)).toEqual(["m2"]);
    expect(toSuspend(s, SLEEP, 2, SHARE, T)).toEqual(["m2", "m1"]);
    const first = admit(s, "m3", "intent", null, SLEEP, SHARE, T);
    expect(first.admission).toMatchObject({ kind: "go", evict: "m2" });
    const second = admit(suspended(first.state, "m2", T), "m4", "message", null, SLEEP, SHARE, T);
    expect(second.admission).toMatchObject({ kind: "go", evict: "m1" });
  });

  it("suspends each bot idle past the timeout, and the idlest others while the margin is short", () => {
    const s = cell(
      [
        resident("m1", { phase: "running", generation: 1, report: idleReport(1), idleSince: T - 10_000 }),
        resident("m2", { phase: "running", generation: 1, report: idleReport(1), idleSince: T - 2_000 }),
        resident("m3", { phase: "running", generation: 1, report: idleReport(1), idleSince: T - 1_000 }),
        resident("m4", { phase: "running", generation: 1, report: { ...idleReport(1), busy: ["turn"] } }),
      ],
      4,
    );
    expect(toSuspend(s, SLEEP, 0, SHARE, T)).toEqual(["m1"]);
    expect(toSuspend(s, SLEEP, 1, SHARE, T)).toEqual(["m1"]);
    expect(toSuspend(s, SLEEP, 2, SHARE, T)).toEqual(["m1", "m2"]);
    expect(toSuspend(s, SLEEP, 1, SHARE, T - 1)).toEqual(["m1"]);
    expect(toSuspend(s, SLEEP, 0, SHARE, T - 1)).toEqual([]);
  });

  it("lets a bot that woke for a routine or an event sleep as soon as its work is done, unless a person came to it", () => {
    const woken = (why: Parameters<typeof admit>[2]) => admit(cell([resident("a")]), "a", why, null, SLEEP, SHARE, T).state;
    const says = (s: CellState, seq: number, at: number, over: Partial<LivenessReport> = {}) => reported(s, "a", { ...idleReport(1, seq), freezable: true, ...over }, at).state;
    const sleepsNow = (s: CellState, at: number) => toSuspend(s, SLEEP, 0, SHARE, at);
    for (const [why, busy] of [["automation", ["check"]], ["automation", ["turn", "session"]], ["event", ["turn", "session"]]] as const) {
      const working = says(woken(why), 1, T + 3_000, { busy, interactedAt: T - 60_000 });
      expect(sleepsNow(working, T + 3_000)).toEqual([]);
      expect(sleepsNow(says(working, 2, T + 4_000, { interactedAt: T - 60_000 }), T + 4_000)).toEqual(["a"]);
    }
    const wait = T + 4_000 + SLEEP.idleTimeoutMs;
    const older = says(woken("automation"), 1, T + 4_000, { freezable: undefined });
    expect([sleepsNow(older, wait - 1), sleepsNow(older, wait)]).toEqual([[], ["a"]]);
    const attended: Record<string, CellState> = {
      "a person woke it": says(woken("message"), 1, T + 4_000),
      "a person came while it woke": says(woken("automation"), 1, T + 4_000, { interactedAt: T + 1_000 }),
      "a person came while it worked": says(says(woken("automation"), 1, T + 3_000, { busy: ["turn"] }), 2, T + 4_000, { interactedAt: T + 3_500 }),
      "a person asked for it once it was up": says(admit(says(woken("automation"), 1, T + 3_000, { busy: ["turn"] }), "a", "terminal", null, SLEEP, SHARE, T + 3_500).state, 2, T + 4_000),
    };
    for (const [why, state] of Object.entries(attended)) {
      expect(sleepsNow(state, wait - 1), why).toEqual([]);
      expect(sleepsNow(state, wait + SLEEP.watchWindowMs), why).toEqual(["a"]);
    }
  });

  it("knows of a person who asked while the bot's wake for a routine still waited, whoever came first", () => {
    const full = cell([resident("a"), resident("b", { phase: "running", generation: 1, report: busyReport(1) })], 1);
    const admitted = (first: "automation" | "intent", second: "automation" | "intent") => {
      const one = admit(full, "a", first, null, SLEEP, SHARE, T).state;
      const both = admit(one, "a", second, null, SLEEP, SHARE, T + 1).state;
      return advanced(suspended(both, "b", T + 2), SHARE, T + 2);
    };
    for (const [first, second] of [["automation", "intent"], ["intent", "automation"]] as const) {
      const done = admitted(first, second);
      expect(done.admitted).toMatchObject([{ machine: "a", why: "message" }]);
      expect(done.state.residents.get("a")).toMatchObject({ phase: "waking", awakeFor: "person" });
    }
    expect(admitted("automation", "automation").state.residents.get("a")).toMatchObject({ phase: "waking", awakeFor: "background" });
  });

  it("holds a bot with nobody there while new software is on its way to it", () => {
    const r = resident("a", { phase: "running", generation: 1, report: { ...idleReport(1), freezable: true }, idleSince: T, awakeFor: "background" });
    expect(sleepsAt(r, SLEEP, new Map())).toBe(T);
    const updating = new Map([["a", T + 60_000]]);
    expect(toSuspend(cell([r]), SLEEP, 0, SHARE, T + 59_999, updating)).toEqual([]);
    expect(toSuspend(cell([r]), SLEEP, 0, SHARE, T + 60_000, updating)).toEqual(["a"]);
    expect(sleepsAt({ ...r, awakeFor: "person" }, SLEEP, updating)).toBe(T + SLEEP.idleTimeoutMs);
  });

  describe("what the account pays for", () => {
    const START = T - 60_000;
    /** How a bot woken for `why`, and then as each report says, is paid for: from when, and until when at the latest. */
    const paid = (why: Parameters<typeof admit>[2], says: readonly [at: number, over?: Partial<LivenessReport>][]) => {
      let state = admit(cell([resident("a")]), "a", why, null, SLEEP, SHARE, START).state;
      return says.map(([at, over], i) => {
        const before = state.residents.get("a")!;
        state = reported(state, "a", { ...idleReport(1, i + 1), freezable: true, ...over }, START + at).state;
        const after = state.residents.get("a")!;
        const [from, until] = [paidFrom(before, after, START, START + at), paidUntil(before, after, SLEEP, START + at)];
        return [from && from - START, until && until - START];
      });
    };
    const turn = { busy: ["turn"] };

    it("begins when it was woken, or ten seconds before its first word after a slower start", () => {
      expect(paid("message", [[3_000, turn]])).toEqual([[0, null]]);
      expect(paid("intent", [[3_000, { busy: ["library", "settings"] }]])).toEqual([[0, null]]);
      expect(paid("automation", [[40_000, turn]])).toEqual([[30_000, null]]);
    });

    it("lasts while there is work, while it waits for more, and while it falls asleep", () => {
      expect(paid("message", [[3_000, turn], [9_000]])[1]).toEqual([null, 29_000]);
      expect(paid("message", [[3_000, turn], [9_000, { interactedAt: START + 8_000 }]])[1]).toEqual([9_000, 29_000]);
      expect(paid("intent", [[3_000, { interactedAt: START + 6_000 }]])).toEqual([[0, 26_000]]);
      expect(paid("message", [[3_000, turn], [9_000, { workDueAt: START + 30_000 }]])[1]).toEqual([null, 40_000]);
      expect(paid("message", [[3_000, turn], [9_000, { workDueAt: START + 600_000 }]])[1]).toEqual([null, 29_000]);
    });

    it("lasts while its answer is still in front of a person, and no longer than they stay", () => {
      const answered = { answeredAt: START + 9_000 };
      expect(paid("message", [[3_000, turn], [9_000, answered]])[1]).toEqual([null, 79_000]);
      expect(paid("message", [[3_000, turn], [9_000, answered], [49_000, { answeredAt: null }]])[2]).toEqual([null, 59_000]);
      expect(paid("message", [[3_000, turn], [9_000, answered], [12_000, { answeredAt: null }]])[2]).toEqual([null, 29_000]);
      expect(paid("message", [[3_000, turn], [9_000, answered], [75_000, { answeredAt: null }]])[2]).toEqual([null, 79_000]);
    });

    it("does not wait for more after a routine or an event, once the box can be frozen", () => {
      expect(paid("automation", [[3_000, turn], [4_000]])[1]).toEqual([null, 14_000]);
      expect(paid("event", [[3_000, turn], [4_000, { freezable: undefined }]])[1]).toEqual([null, 24_000]);
    });

    it("ends with a report that came late when the work did, and begins again only with work or a person", () => {
      const [, late, upkeep, more, person] = paid("message", [
        [3_000, turn],
        [50_000, { firstAttemptAt: START + 9_000 }],
        [51_000, { busy: ["library"] }],
        [52_000, turn],
        [53_000, { busy: ["settings"], interactedAt: START + 53_000 }],
      ]);
      expect(late).toEqual([null, 29_000]);
      expect(upkeep).toEqual([null, null]);
      expect([more![0], person![0]]).toEqual([52_000, 53_000]);
    });

    it("leaves out a box that nobody can reach", () => {
      expect(paid("message", [[3_000, turn], [9_000, { busy: ["lost"] }], [70_000, turn]])).toEqual([[0, null], [null, 9_000], [70_000, null]]);
    });

    it("leaves out a move, and a machine that nobody of the account woke, until one of them uses it", () => {
      expect(paid("move", [[3_000, { busy: ["library"] }], [5_000], [6_000, turn]]).map(([from]) => from)).toEqual([null, null, 6_000]);
      const found = reconcile(cell([resident("a")]), lists(["a"]), T).state;
      const says = (s: CellState, over: Partial<LivenessReport>) => {
        const before = s.residents.get("a")!;
        return paidFrom(before, reported(s, "a", { ...idleReport(1), ...over }, T + 5_000).state.residents.get("a")!, T, T + 5_000);
      };
      expect(says(found, { busy: ["library"] })).toBe(null);
      expect(says(found, { busy: ["check"] })).toBe(T + 5_000);
      expect(says(found, { busy: ["ask"] })).toBe(T + 5_000);
      expect(says(found, { interactedAt: T + 4_000 })).toBe(T + 5_000);
      expect(says(admit(found, "a", "message", null, SLEEP, SHARE, T + 1).state, turn)).toBe(T + 5_000);
    });
  });

  it("names a woken machine whose box never said a word, but not one that runs by itself", () => {
    const waking = admit(cell([resident("a")]), "a", "message", null, SLEEP, SHARE, T).state;
    expect(mute(waking, T + HELLO_MS - 1)).toEqual([]);
    expect(mute(waking, T + HELLO_MS)).toEqual(["a"]);
    expect(mute(reported(waking, "a", busyReport(1), T + 5_000).state, T + HELLO_MS)).toEqual([]);
    const byItself = reconcile(cell([resident("a")]), lists(["a"]), T).state;
    expect(mute(byItself, T + 10 * HELLO_MS)).toEqual([]);
    expect(byItself.residents.get("a")).toMatchObject({ phase: "running", awakeFor: "pool" });
  });

  describe("of a visitor", () => {
    const asleep = (over: Partial<Resident> = {}) => cell([resident("a", { generation: 4, since: T, ...over })]);
    const visit = (startedAt: number, over: Partial<Listed> = {}) => lists(["a"], 2, { startedAt, pages: ["draft"], ...over });
    const found = (s: CellState, listed: Occupancy, now: number, lookedAt?: number) => {
      const { state, ended } = reconcile(s, listed, now, lookedAt);
      const { phase, generation, awakeFor, since } = state.residents.get("a")!;
      return { state, ended, a: `${phase}/${generation} for ${awakeFor}`, since: since - T };
    };

    it("starts as a page that anyone may open starts the machine, even as it had only just slept", () => {
      expect(found(asleep(), visit(T + 5_000), T + 6_000)).toMatchObject({ a: "running/5 for visitor", since: 5_000, ended: [] });
      expect(found(asleep(), visit(T - 300), T + 1_000)).toMatchObject({ a: "running/5 for visitor", since: -300 });
    });

    it("is none for a machine that shows no page, whose start is unknown, or that the list says still runs", () => {
      const at = T + SETTLE_MS.asleep;
      expect(found(asleep(), visit(T + 5_000, { pages: [] }), T + 6_000).a).toBe("asleep/4 for person");
      expect(found(asleep(), visit(T + 5_000, { pages: [] }), at).a).toBe("running/5 for pool");
      expect(found(asleep({ since: 0 }), visit(T - 60_000), T).a).toBe("running/5 for pool");
      expect(found(asleep(), visit(T - 60_000), T + 1_000).a).toBe("asleep/4 for person");
      expect(found(asleep(), visit(T + 5_000, { running: false }), at).a).toBe("asleep/4 for person");
    });

    it("ends when the provider put the machine to sleep, however late the pool looks", () => {
      const { state } = found(asleep(), visit(T + 5_000), T + 6_000);
      const later = (changedAt: number) => found(state, visit(T + 5_000, { running: false, changedAt }), T + 60_000);
      expect(later(T + 38_000)).toMatchObject({ a: "asleep/5 for visitor", ended: [{ machine: "a", generation: 5, at: T + 38_000 }] });
      expect(later(T + 90_000).ended[0]!.at).toBe(T + 60_000);
      expect(later(T + 5_000).ended[0]!.at).toBe(T + 60_000);
      expect(found(state, lists([]), T + 60_000).ended[0]!.at).toBe(T + 60_000);
    });

    it("is over at the last look before another one that follows it", () => {
      const { state } = found(asleep(), visit(T + 5_000), T + 6_000);
      expect(found(state, visit(T + 5_000), T + 36_000, T + 6_000)).toMatchObject({ a: "running/5 for visitor", ended: [] });
      expect(found(state, visit(T + 50_000), T + 51_000, T + 36_000)).toMatchObject({ a: "running/6 for visitor", since: 50_000, ended: [{ machine: "a", generation: 5, at: T + 36_000 }] });
    });

    it("starts late for one that the pool saw starting, before the list knew since when it runs", () => {
      const early = found(asleep(), visit(T - 60_000), T + 20_000);
      expect(early.a).toBe("running/5 for pool");
      expect(found(early.state, visit(T + 22_000), T + 24_000, T + 20_000)).toMatchObject({ a: "running/6 for visitor", since: 22_000 });
    });

    it("leaves the machine to its provider, which alone sees them go, until its person or its own work comes", () => {
      const { state } = found(asleep(), visit(T + 5_000), T + 6_000);
      const alone = reported(state, "a", idleReport(5), T + 7_000).state;
      for (const s of [state, alone]) {
        expect(toSuspend(s, SLEEP, 0, SHARE, T + HELLO_MS)).toEqual([]);
        expect(keepsAwake(s.residents.get("a")!, SLEEP, new Map(), T + 8_000)).toBe(false);
      }
      const uses = (over: Partial<LivenessReport>) => reported(alone, "a", { ...idleReport(5, 2), ...over }, T + 9_000).state.residents.get("a")!;
      expect(uses({}).awakeFor).toBe("visitor");
      expect(uses({ busy: ["turn"] }).awakeFor).toBe("background");
      expect(uses({ interactedAt: T + 9_000 }).awakeFor).toBe("person");
      expect(paidUntil(state.residents.get("a")!, alone.residents.get("a")!, SLEEP, T + 7_000)).toBe(null);
      const person = admit(state, "a", "message", null, SLEEP, SHARE, T + 9_000);
      expect([person.admission, person.state.residents.get("a")!.awakeFor]).toEqual([{ kind: "already" }, "person"]);
      expect(found(person.state, visit(T + 50_000), T + 51_000).a).toBe("running/5 for person");
    });

    describe("may have the machine up", () => {
      const up = (s: CellState) => s.residents.get("a")!;
      /** The state after a visit of `ms` that started then. */
      const after = (s: CellState, startedAt: number, ms: number) => {
        const { state } = found(s, visit(startedAt), startedAt + 1_000);
        return found(state, visit(startedAt, { running: false, changedAt: startedAt + ms }), startedAt + ms + 20_000).state;
      };

      it("for an hour in all since a page was last shared, then the pool puts it to sleep", () => {
        const before = after(after(asleep(), T + 5_000, 20 * M), T + 30 * M, 15 * M);
        const last = found(before, visit(T + 60 * M), T + 61 * M).state;
        for (const [at, over] of [[85 * M - 1, false], [85 * M, true]] as const) {
          expect(visitsOver(up(last), T + at)).toBe(over);
          expect(toSuspend(last, SLEEP, 0, SHARE, T + at)).toEqual(over ? ["a"] : []);
        }
        const again = shared(last, "a");
        expect([visitsOver(up(again), T + 85 * M), visitsOver(up(again), T + 120 * M)]).toEqual([false, true]);
        expect(shared(last, "gone")).toBe(last);
      });

      it("without the time that its person or its own work had it up as well", () => {
        const { state } = found(asleep(), visit(T), T + 1_000);
        for (const joined of [admit(state, "a", "message", null, SLEEP, SHARE, T + 10 * M).state, reported(state, "a", busyReport(5), T + 10 * M).state]) {
          const later = suspended(joined, "a", T + 100 * M);
          expect(visitsOver(up(found(later, visit(T + 200 * M), T + 201 * M).state), T + 250 * M - 1)).toBe(false);
          expect(visitsOver(up(found(later, visit(T + 200 * M), T + 201 * M).state), T + 250 * M)).toBe(true);
        }
      });

      it("counting one that another followed before the pool looked again up to its last look", () => {
        const { state } = found(asleep(), visit(T), T + 1_000);
        const next = found(state, visit(T + 40 * M), T + 41 * M, T + 30 * M).state;
        expect([visitsOver(up(next), T + 70 * M - 1), visitsOver(up(next), T + 70 * M)]).toEqual([false, true]);
      });

      it("only while no other bot of its account needs the slot", () => {
        const s = { ...cell([resident("a", { generation: 4, since: T }), resident("b")], 4) };
        const { state } = found(s, visit(T + 5_000), T + 6_000);
        expect(admit(state, "b", "message", null, SLEEP, () => 1, T + 7_000).admission).toEqual({ kind: "go", generation: 1, evict: "a" });
      });
    });
  });

  it("has the provider keep up what works, wakes or waits, and what only new software holds", () => {
    const keeps = (over: Partial<Resident>, updating = new Map<string, number>()) => keepsAwake(resident("a", { phase: "running", generation: 1, report: idleReport(1), since: T, ...over }), SLEEP, updating, T + 1_000);
    expect(keeps({ report: busyReport(1) })).toBe(true);
    expect(keeps({ phase: "waking", report: null })).toBe(true);
    expect(keeps({})).toBe(false);
    expect(keeps({ report: null, awakeFor: "pool" })).toBe(false);
    expect(keeps({ phase: "asleep", report: null })).toBe(false);
    expect(keeps({ awakeFor: "background" }, new Map([["a", T + 60_000]]))).toBe(true);
    expect(keeps({ awakeFor: "background" }, new Map([["a", T + 1_000]]))).toBe(false);
    expect(keeps({ awakeFor: "person" }, new Map([["a", T + 60_000]]))).toBe(false);
  });

  it("trusts the provider's list on a suspending machine only once its suspend is long over", () => {
    const s = cell([resident("m1", { phase: "suspending", generation: 3, since: T }), resident("m2", { phase: "suspending", generation: 5, since: T })]);
    const listed = lists(["m2"]);
    const waited = admit(s, "m1", "message", null, SLEEP, SHARE, T).state;
    const under = reconcile(waited, listed, T + SETTLE_MS.suspending - 1);
    expect(phases(under.state)).toEqual({ m1: "suspending/3", m2: "suspending/5" });
    expect(under.ended).toEqual([]);
    const over = reconcile(waited, listed, T + SETTLE_MS.suspending);
    expect(phases(over.state)).toEqual({ m1: "asleep/3", m2: "running/6" });
    expect(advanced(over.state, SHARE, T + SETTLE_MS.suspending).admitted).toEqual([{ machine: "m1", generation: 4, why: "message", warm: null }]);
  });

  it("trusts no list on a machine that changed after it was asked for, or whose slow wake may still be under way", () => {
    const s = cell(
      [
        resident("m1", { phase: "running", generation: 2, report: busyReport(2), since: T + 1 }),
        resident("m2", { phase: "asleep", generation: 5, since: T + 1 }),
        resident("m3", { phase: "waking", generation: 7, since: T - 25_000 }),
      ],
      4,
    );
    const r = reconcile(s, lists(["m2"], 4), T);
    expect(phases(r.state)).toEqual({ m1: "running/2", m2: "asleep/5", m3: "waking/7" });
    expect(r.ended).toEqual([]);
  });

  it("reconciles against what the provider runs: missing ones end, unknown ones count busy, waiters get freed slots", () => {
    const s = cell([
      resident("m1", { phase: "running", generation: 2, report: { ...idleReport(2), busy: ["turn"] } }),
      resident("m2", { phase: "waking", generation: 5, since: T - SETTLE_MS.waking + 1 }),
      resident("m3", { generation: 1 }),
      resident("m4", { generation: 8 }),
    ]);
    const waited = admit({ ...s, waiting: [] }, "m4", "message", null, SLEEP, SHARE, T).state;
    const r = reconcile(waited, { ...lists(["m3"]), running: 2 }, T);
    expect(r.ended).toEqual([{ machine: "m1", generation: 2, at: T }]);
    expect(phases(r.state)).toEqual({ m1: "asleep/2", m2: "waking/5", m3: "running/2", m4: "asleep/8" });
    expect(advanced(r.state, SHARE, T).admitted).toEqual([]);
    expect(r.drift).toBe(0);
    const later = reconcile(r.state, lists(["m3"]), T + SETTLE_MS.waking);
    expect(later.ended).toEqual([{ machine: "m2", generation: 5, at: T + SETTLE_MS.waking }]);
    const after = advanced(later.state, SHARE, T + SETTLE_MS.waking);
    expect(after.admitted).toEqual([{ machine: "m4", generation: 9, why: "message", warm: null }]);
    expect(reconcileEveryMs(after.state)).toBe(30_000);
    expect(reconcileEveryMs(cell([resident("m1")]))).toBe(600_000);
    expect(reconcileEveryMs({ ...cell([resident("m1")]), waiting: [{ machine: "m1", why: "message", warm: null, at: T }] })).toBe(30_000);
  });
});

describe("machines the pool does not hold", () => {
  it("counts Sprites running outside the pool as taken slots, so a wake waits instead of overcommitting", () => {
    const seen = reconcile(cell([resident("m1")]), lists(["stray-a", "stray-b"]), T);
    expect(seen.state.strays).toBe(2);
    expect(occupied(seen.state)).toBe(2);
    expect(admit(seen.state, "m1", "message", null, SLEEP, SHARE, T).admission).toEqual({ kind: "wait", ahead: 0, behind: "cell" });
  });

  it("frees a stray's slot once the provider stops running it", () => {
    const seen = reconcile(cell([resident("m1")]), lists(["stray-a"]), T);
    const gone = reconcile(seen.state, lists([]), T + 1);
    expect(gone.state.strays).toBe(0);
  });

  it("puts a wake the provider refused back asleep at the head of the line", () => {
    const go = admit(cell([resident("m1"), resident("m2")]), "m1", "message", "s1", SLEEP, SHARE, T);
    expect(phases(go.state)).toEqual({ m1: "waking/1", m2: "asleep/0" });
    const back = refused({ ...go.state, waiting: [{ machine: "m2", why: "intent", warm: null, at: T - 5 }] }, "m1", "message", "s1", T + 1);
    expect(phases(back)).toEqual({ m1: "asleep/1", m2: "asleep/0" });
    expect(back.waiting.map((w) => [w.machine, w.warm])).toEqual([["m1", "s1"], ["m2", null]]);
  });
});

describe("an account's share: its bots wait only behind its own", () => {
  const running = (m: string, account: string, report: LivenessReport | null = busyReport(1), over: Partial<Resident> = {}) =>
    resident(m, { phase: "running", generation: 1, report, ...over }, account);

  it("holds a wake behind the account's running share while the cell has room, and lets another account by", () => {
    const s = cell([running("a1", "a"), running("a2", "a"), resident("a3", {}, "a"), resident("b1", {}, "b")], 4);
    const held = admit(s, "a3", "automation", null, SLEEP, upTo(2), T);
    expect(held.admission).toEqual({ kind: "wait", ahead: 0, behind: "account" });
    const other = admit(held.state, "b1", "message", null, SLEEP, upTo(2), T + 1);
    expect(other.admission).toEqual({ kind: "go", generation: 1, evict: null });
    expect(phases(other.state)).toMatchObject({ a3: "asleep/0", b1: "waking/1" });
  });

  it("keeps an account's wakes in order, counting only its own ahead", () => {
    let s = cell([running("a1", "a"), resident("a2", {}, "a"), resident("a3", {}, "a"), running("b1", "b"), resident("b2", {}, "b")], 4);
    s = admit(s, "a2", "message", null, SLEEP, upTo(1), T).state;
    const b = admit(s, "b2", "message", null, SLEEP, upTo(1), T + 1);
    expect(b.admission).toEqual({ kind: "wait", ahead: 0, behind: "account" });
    const a = admit(b.state, "a3", "message", null, SLEEP, upTo(1), T + 2);
    expect(a.admission).toEqual({ kind: "wait", ahead: 1, behind: "account" });
  });

  it("takes the slot of the account's own idle bot, and for a turn or a routine one only looked at, never one with work due", () => {
    const watched = { ...idleReport(1), interactedAt: T - 5_000 };
    const due = { ...idleReport(1), workDueAt: T + 5_000 };
    const s = cell([running("a1", "a", watched), running("a2", "a", due), resident("a3", {}, "a"), running("b1", "b", idleReport(1), { idleSince: T - 60_000 })], 4);
    expect(admit(s, "a3", "intent", null, SLEEP, upTo(2), T).admission).toEqual({ kind: "wait", ahead: 0, behind: "account" });
    const go = admit(s, "a3", "automation", null, SLEEP, upTo(2), T);
    expect(go.admission).toEqual({ kind: "go", generation: 1, evict: "a1" });
    expect(phases(go.state)).toMatchObject({ a1: "suspending/1", a2: "running/1", a3: "waking/1", b1: "running/1" });
    const idle = cell([running("a1", "a", watched), running("a2", "a", idleReport(1), { idleSince: T - 1_000 }), resident("a3", {}, "a")], 4);
    expect(admit(idle, "a3", "intent", null, SLEEP, upTo(2), T).admission).toEqual({ kind: "go", generation: 1, evict: "a2" });
    expect(victim(cell([running("a1", "a"), running("a2", "a", due)], 4), SLEEP, T, { account: "a" as AccountId, watched: true })).toBe(null);
  });

  it("lets a freed share admit the account's next wake past another account's held one", () => {
    let s = cell([running("a1", "a"), resident("a2", {}, "a"), running("b1", "b"), resident("b2", {}, "b")], 4);
    s = admit(s, "b2", "message", null, SLEEP, upTo(1), T).state;
    s = admit(s, "a2", "message", null, SLEEP, upTo(1), T + 1).state;
    expect(s.waiting.map((w) => w.machine)).toEqual(["b2", "a2"]);
    const done = advanced(suspended(s, "a1", T + 2), upTo(1), T + 2);
    expect(done.admitted.map((a) => a.machine)).toEqual(["a2"]);
    expect(done.state.waiting.map((w) => w.machine)).toEqual(["b2"]);
  });

  it("runs as many of each account's bots as its own plan does, and lets the rest go once the plan runs more", () => {
    const plans: Record<string, number> = { free: 3, plus: 10 };
    const share = (account: AccountId) => plans[account]!;
    const residents = [...[1, 2, 3, 4].map((i) => resident(`f${i}`, {}, "free")), ...Array.from({ length: 11 }, (_, i) => resident(`p${i}`, {}, "plus"))];
    let s = cell(residents, 100);
    const answers = residents.map((r) => {
      const next = admit(s, r.machine, "automation", null, SLEEP, share, T);
      s = next.state;
      return next.admission;
    });
    expect(answers.filter((a) => a.kind === "go")).toHaveLength(13);
    expect(answers.filter((a) => a.kind === "wait")).toEqual([{ kind: "wait", ahead: 0, behind: "account" }, { kind: "wait", ahead: 0, behind: "account" }]);
    expect(advanced(s, share, T).admitted).toEqual([]);
    expect(waitingForCell(s, share)).toBe(0);
    plans.free = 10;
    expect(advanced(s, share, T).admitted.map((a) => a.machine)).toEqual(["f4"]);
  });

  it("puts the account's bots to sleep for its wakes in line as soon as they are idle, as many as it takes", () => {
    const lingering = { ...idleReport(1), answeredAt: T - 1_000 };
    const mine = [running("a1", "a", lingering, { idleSince: T - 1_000 }), running("a2", "a", idleReport(1), { idleSince: T - 500 }), running("a3", "a"), running("b1", "b", idleReport(1), { idleSince: T - 5_000 })];
    const s = (...waiting: string[]): CellState => ({ ...cell([...mine, resident("a4", {}, "a"), resident("a5", {}, "a"), resident("a6", {}, "a")], 100), waiting: waiting.map((machine) => ({ machine, why: "message", warm: null, at: T })) });
    expect(toSuspend(s(), SLEEP, 0, upTo(3), T)).toEqual([]);
    expect(toSuspend(s("a4"), SLEEP, 0, upTo(3), T)).toEqual(["a2"]);
    expect(toSuspend(s("a4", "a5", "a6"), SLEEP, 0, upTo(3), T)).toEqual(["a2", "a1"]);
    expect(toSuspend(s("a4"), SLEEP, 0, upTo(4), T)).toEqual([]);
    const waits = s("a4");
    const going = { ...waits, residents: new Map(waits.residents).set("a2", { ...waits.residents.get("a2")!, phase: "suspending" }) };
    expect(toSuspend(going, SLEEP, 0, upTo(3), T)).toEqual([]);
  });

  it("starts nothing for a wake that was called off", () => {
    let s = cell([running("a1", "a"), resident("a2", {}, "a")], 4);
    s = unlined(admit(s, "a2", "message", null, SLEEP, upTo(1), T).state, "a2");
    expect(advanced(suspended(s, "a1", T), upTo(1), T)).toMatchObject({ admitted: [], state: { waiting: [] } });
  });
});

describe("bots on slow hosts", () => {
  const HOUR = 60 * 60_000;
  const NOW = 30 * 24 * HOUR;
  const host = (wakes: number[], moves = 0, movedAt = 0) => ({ wakes, moves, movedAt });
  const slept = (m: string, over: Partial<Resident> = {}) => resident(m, { since: NOW - HOUR, restartable: true, host: host([4_000, 4_200, 3_900]), ...over });
  const due = (r: Resident, sleep = SLEEP) => (movesAt(r, sleep, NOW) ?? Infinity) <= NOW;

  it("goes by the middle one of the last five wakes, once three tell", () => {
    let s = cell([resident("m1")]);
    const usual = () => usualWake(s.residents.get("m1")!.host);
    for (const [ms, expected] of [[9_000, null], [4_000, null], [1_000, 4_000], [2_000, 4_000], [2_100, 2_100], [2_200, 2_100]] as const) {
      s = woken(s, "m1", ms, HOUR);
      expect(usual()).toBe(expected);
    }
    expect(s.residents.get("m1")!.host.wakes).toEqual([2_200, 2_100, 2_000, 1_000, 4_000]);
  });

  it("does not go by a wake that waited for the machine to fall asleep, or found it awake", () => {
    const s = cell([resident("m1")]);
    expect(woken(s, "m1", 6_000, SOUND_ASLEEP_MS - 1)).toBe(s);
    expect(woken(s, "m1", 700, HOUR)).toBe(s);
    expect(woken(s, "m1", 6_000, SOUND_ASLEEP_MS).residents.get("m1")!.host.wakes).toEqual([6_000]);
  });

  it("moves a bot only where it usually wakes slowly, after half an hour asleep, and nothing it left running would end", () => {
    expect(due(slept("m1"))).toBe(true);
    expect(movesAt(slept("m1", { since: NOW - 60_000 }), SLEEP, NOW)).toBe(NOW - 60_000 + MOVE_AFTER_MS);
    for (const [why, over] of Object.entries({
      "one slow wake": { host: host([9_000]) },
      "a slow wake among quick ones": { host: host([9_000, 2_000, 2_100]) },
      "something runs there": { restartable: false },
      awake: { phase: "running" },
      "falling asleep": { phase: "suspending" },
      "a spare": { owner: null },
    } satisfies Record<string, Partial<Resident>>)) {
      expect(due(slept("m1", over)), why).toBe(false);
    }
    expect(due(slept("m1"), { ...SLEEP, slowWakeMs: 0 }), "turned off").toBe(false);
  });

  it("gives up after three moves in a row, says so, and tries again a week later", () => {
    const wakes = [4_000, 4_000, 4_000];
    expect(due(slept("m1", { host: host(wakes, 2, NOW - HOUR) }))).toBe(true);
    const given = slept("m1", { host: host(wakes, 3, NOW - HOUR) });
    expect(due(given)).toBe(false);
    expect(stillSlow(given, SLEEP, NOW)).toBe(true);
    expect(due(slept("m1", { host: host(wakes, 3, NOW - 8 * 24 * HOUR) }))).toBe(true);
    expect(alerts([load("a", { stillSlow: 1 })], DEFAULT_SETTINGS.pool)).toEqual(["a has 1 bot that still wakes slowly after 3 moves to other hosts. Runtime updates shows how long each takes."]);
  });

  it("moves the one asleep the longest first, never with a wake waiting or on the last free slots", () => {
    const both = [slept("m1"), slept("m2", { since: NOW - 2 * HOUR })];
    expect(toMove(cell(both), SLEEP, 1, NOW)).toBe("m2");
    expect(toMove({ ...cell(both), waiting: [{ machine: "m3", why: "message", warm: null, at: NOW }] }, SLEEP, 1, NOW)).toBe(null);
    expect(toMove(cell([...both, resident("m3", { phase: "running" })]), SLEEP, 1, NOW)).toBe(null);
  });

  it("has a wake wait for the move, then starts it, and learns the new host from the wakes there", () => {
    const moving = startMove(cell([slept("m1", { generation: 4, host: host([4_000, 4_000, 4_000], 1, NOW - HOUR) })]), "m1", NOW);
    const asked = admit(moving, "m1", "message", "s1", SLEEP, SHARE, NOW + 1);
    expect(asked.admission).toMatchObject({ kind: "wait" });
    const there = moved(asked.state, "m1", NOW + 2);
    expect(there.residents.get("m1")!.host).toEqual(host([], 2, NOW + 2));
    const done = advanced(suspended(there, "m1", NOW + 2), SHARE, NOW + 2);
    expect(done.admitted).toEqual([{ machine: "m1", generation: 5, why: "message", warm: "s1" }]);
    expect(done.state.residents.get("m1")).toMatchObject({ phase: "waking", restartable: false });
  });

  it("asks no more of one that stayed after all, until its next sleep", () => {
    const s = cell([slept("m1")]);
    const stayed = suspended(startMove(s, "m1", NOW), "m1", NOW).residents.get("m1")!;
    expect(stayed).toMatchObject({ phase: "asleep", host: s.residents.get("m1")!.host });
    expect(movesAt(stayed, SLEEP, NOW)).toBe(null);
  });
});
