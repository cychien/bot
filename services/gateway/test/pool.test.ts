// The pool's pure rules (A26): placement with no overcommit, one decider for slots, sleep from the Desk's reports.
import { describe, expect, it } from "vitest";
import type { AccountId, BotId } from "../src/identity";
import type { LivenessReport } from "../src/machine";
import {
  type CellLoad,
  type CellSettings,
  type CellState,
  DEFAULT_SETTINGS,
  HOLD_MS,
  type Resident,
  WAKE_SETTLE_MS,
  admit,
  expansion,
  isStandby,
  left,
  occupied,
  place,
  reconcile,
  reconcileEveryMs,
  refused,
  reported,
  room,
  settingsProblems,
  sparesToMake,
  standing,
  standingChangesAt,
  suspended,
  toSuspend,
  victim,
} from "../src/pool";

const SLEEP = DEFAULT_SETTINGS.sleep;
const LIMIT_2: CellSettings = { runningLimit: 2, fillLine: 2, spares: 0, state: "open" };
const T = 1_000_000;

function load(cell: string, over: Partial<CellLoad> = {}): CellLoad {
  return { provider: "sprites", cell, settings: { ...LIMIT_2 }, residents: 1, spares: 0, running: 0, peakRunning: 0, billedBy: "parent", registeredAt: 1, ...over };
}

function resident(machine: string, over: Partial<Resident> = {}): Resident {
  return { machine, owner: { account: "owner" as AccountId, bot: machine as BotId }, phase: "asleep", generation: 0, report: null, idleSince: null, since: 0, ...over };
}

function cell(residents: Resident[], settings: CellSettings = LIMIT_2): CellState {
  return { settings, residents: new Map(residents.map((r) => [r.machine, r])), waiting: [] };
}

function idleReport(generation: number, seq = 1): LivenessReport {
  return { generation, seq, busy: [], interactedAt: null, workDueAt: null };
}

const phases = (s: CellState) => Object.fromEntries([...s.residents.values()].map((r) => [r.machine, `${r.phase}/${r.generation}`]));

describe("settings", () => {
  it("refuses overcommit, negatives, a margin that leaves no slot, and a watch window under a minute", () => {
    expect(settingsProblems(DEFAULT_SETTINGS, [])).toEqual([]);
    const bad = { ...DEFAULT_SETTINGS, pool: { ...DEFAULT_SETTINGS.pool, freeSlotMargin: 2 }, sleep: { ...SLEEP, watchWindowMs: 30_000, prewakeMs: -1 } };
    expect(settingsProblems(bad, [{ cell: "bot-979", settings: { runningLimit: 2, fillLine: 3, spares: 1, state: "open" } }])).toEqual([
      "bot-979: the fill line 3 is above the running limit 2, which would overcommit.",
      "bot-979: a free-slot margin of 2 leaves no slot to run in (limit 2).",
      "sleep.prewakeMs must be a number of 0 or more.",
      "The watch window must be at least a minute.",
    ]);
  });

  it("gives a cell room for the lower of its fill line and its running limit", () => {
    expect([room(LIMIT_2), room({ ...LIMIT_2, fillLine: 1 }), room({ ...LIMIT_2, fillLine: 5 })]).toEqual([2, 1, 2]);
  });
});

describe("placement", () => {
  it("fills the cell with the most headroom, then the oldest standby, then waits", () => {
    const a = load("a", { residents: 1 });
    const b = load("b", { residents: 1, spares: 1, settings: { ...LIMIT_2, runningLimit: 4, fillLine: 4 } });
    const c = load("c", { residents: 0, registeredAt: 2 });
    expect(isStandby(c)).toBe(true);
    expect(place([a, b, c])?.cell).toBe("b");
    expect(place([load("a", { residents: 2 }), c, load("d", { residents: 0, registeredAt: 1 })])?.cell).toBe("d");
    expect(place([load("a", { residents: 2 }), load("b", { residents: 1, spares: 1 })])?.cell).toBe("b");
    expect(place([load("a", { residents: 2 }), load("b", { residents: 2 })])).toBe(null);
    expect(place([load("a", { residents: 1, settings: { ...LIMIT_2, state: "draining" } })])).toBe(null);
  });

  it("keeps a spare only where there is room, and none in a standby", () => {
    const one = { ...LIMIT_2, spares: 1 };
    expect(sparesToMake(load("a", { residents: 1, settings: one }))).toBe(1);
    expect(sparesToMake(load("a", { residents: 2, settings: one }))).toBe(0);
    expect(sparesToMake(load("a", { residents: 1, spares: 1, settings: one }))).toBe(0);
    expect(sparesToMake(load("a", { residents: 0, settings: one }))).toBe(0);
  });

  it("asks to grow when no standby is left, and alerts at the peak line and the link cap", () => {
    const settings = { ...DEFAULT_SETTINGS.pool, linkedCap: 3 };
    expect(expansion([load("a", { peakRunning: 1 }), load("b", { residents: 0 })], { ...settings, linkedCap: 10 })).toEqual({ grow: 0, alerts: [] });
    expect(expansion([load("a", { peakRunning: 2 }), load("b", { peakRunning: 1 })], settings)).toEqual({
      grow: 1,
      alerts: ["Peak running was 3 of 4 slots (75%), at or above the 70% alert line.", "parent bills 2 cells of its 3 linked organizations."],
    });
  });
});

describe("standing", () => {
  it("is busy with work or no report, watched within the window or before due work, else idle", () => {
    expect(standing(null, SLEEP, T)).toBe("busy");
    expect(standing({ ...idleReport(1), busy: ["turn"] }, SLEEP, T)).toBe("busy");
    expect(standing({ ...idleReport(1), interactedAt: T - 299_999 }, SLEEP, T)).toBe("watched");
    expect(standing({ ...idleReport(1), interactedAt: T - 300_000 }, SLEEP, T)).toBe("idle");
    expect(standing({ ...idleReport(1), workDueAt: T + 15_000 }, SLEEP, T)).toBe("watched");
    expect(standing({ ...idleReport(1), workDueAt: T + 15_001 }, SLEEP, T)).toBe("idle");
  });

  it("names when time alone changes the standing", () => {
    expect(standingChangesAt({ ...idleReport(1), interactedAt: T - 60_000, workDueAt: T + 600_000 }, SLEEP, T)).toBe(T + 240_000);
    expect(standingChangesAt({ ...idleReport(1), workDueAt: T + 60_000 }, SLEEP, T)).toBe(T + 45_000);
    expect(standingChangesAt({ ...idleReport(1), busy: ["turn"] }, SLEEP, T)).toBe(null);
    expect(standingChangesAt(idleReport(1), SLEEP, T)).toBe(null);
  });
});

describe("slots, with a provider limit of 2 (A26)", () => {
  it("admits while a slot is free, and calls a running or waking machine already there", () => {
    let s = cell([resident("m1"), resident("m2"), resident("m3")]);
    const first = admit(s, "m1", "message", null, SLEEP, T);
    expect(first.admission).toEqual({ kind: "go", generation: 1, evict: null });
    s = first.state;
    expect(admit(s, "m1", "intent", null, SLEEP, T).admission).toEqual({ kind: "already" });
    s = admit(s, "m2", "message", null, SLEEP, T).state;
    expect(occupied(s)).toBe(2);
    expect(phases(s)).toEqual({ m1: "waking/1", m2: "waking/1", m3: "asleep/0" });
  });

  it("never evicts a busy, watched, or unreported bot: the third wake waits, and keeps its place", () => {
    const s = cell([resident("m1", { phase: "running", generation: 1, report: { ...idleReport(1), busy: ["turn"] } }), resident("m2", { phase: "running", generation: 1, report: { ...idleReport(1), interactedAt: T } }), resident("m3")]);
    const waited = admit(s, "m3", "message", "s1", SLEEP, T);
    expect(waited.admission).toEqual({ kind: "wait", ahead: 0 });
    expect(waited.state.waiting).toEqual([{ machine: "m3", why: "message", warm: "s1", at: T }]);
    expect(admit(waited.state, "m3", "intent", null, SLEEP, T + 5).state.waiting).toEqual([{ machine: "m3", why: "message", warm: "s1", at: T }]);
    expect(victim(s, SLEEP, T)).toBe(null);
  });

  it("puts a turn ahead of an intent in line, and moves an intent up when a turn comes for it", () => {
    const busy = { ...idleReport(1), busy: ["turn"] };
    let s = cell([resident("m1", { phase: "running", generation: 1, report: busy }), resident("m2", { phase: "running", generation: 1, report: busy }), resident("m3"), resident("m4"), resident("m5")]);
    s = admit(s, "m3", "intent", null, SLEEP, T).state;
    s = admit(s, "m4", "intent", null, SLEEP, T + 1).state;
    const turn = admit(s, "m5", "event", null, SLEEP, T + 2);
    expect(turn.admission).toEqual({ kind: "wait", ahead: 0 });
    const up = admit(turn.state, "m4", "message", null, SLEEP, T + 3);
    expect(up.admission).toEqual({ kind: "wait", ahead: 1 });
    expect(up.state.waiting.map((w) => `${w.machine}:${w.why}`)).toEqual(["m5:event", "m4:message", "m3:intent"]);
  });

  it("evicts the longest idle bot when no slot is free, and promises its slot to the waker at once", () => {
    const s = cell([
      resident("m1", { phase: "running", generation: 4, report: idleReport(4), idleSince: T - 5_000 }),
      resident("m2", { phase: "running", generation: 2, report: idleReport(2), idleSince: T - 9_000 }),
      resident("m3"),
    ]);
    const go = admit(s, "m3", "message", null, SLEEP, T);
    expect(go.admission).toEqual({ kind: "go", generation: 1, evict: "m2" });
    expect(phases(go.state)).toEqual({ m1: "running/4", m2: "suspending/2", m3: "waking/1" });
    expect(admit(go.state, "m1", "message", null, SLEEP, T).admission).toEqual({ kind: "already" });
  });

  it("frees a slot only when the suspend completes, and gives it to the head of the line", () => {
    const busy = { ...idleReport(1), busy: ["turn"] };
    let s = cell([resident("m1", { phase: "suspending", generation: 1 }), resident("m2", { phase: "running", generation: 1, report: busy }), resident("m3", { generation: 6 })]);
    const waited = admit(s, "m3", "message", null, SLEEP, T);
    expect(waited.admission).toEqual({ kind: "wait", ahead: 0 });
    const done = suspended(waited.state, "m1", T + 200);
    expect(done.admitted).toEqual({ machine: "m3", generation: 7, why: "message", warm: null });
    expect(phases(done.state)).toEqual({ m1: "asleep/1", m2: "running/1", m3: "waking/7" });
    expect(done.state.waiting).toEqual([]);
    s = done.state;
    expect(admit(s, "m1", "message", null, SLEEP, T + 300).admission).toEqual({ kind: "wait", ahead: 0 });
  });

  it("gives a slot to the head of the line when a running machine leaves for good", () => {
    const busy = { ...idleReport(1), busy: ["turn"] };
    const s = cell([resident("m1", { phase: "running", generation: 1, report: busy }), resident("m2", { phase: "running", generation: 1, report: busy }), resident("m3", { generation: 6 })]);
    const waited = admit(s, "m3", "message", null, SLEEP, T);
    expect(waited.admission).toEqual({ kind: "wait", ahead: 0 });
    const done = left(waited.state, "m1", T + 100);
    expect(done.admitted).toEqual([{ machine: "m3", generation: 7, why: "message", warm: null }]);
    expect(phases(done.state)).toEqual({ m2: "running/1", m3: "waking/7" });
    expect(done.state.waiting).toEqual([]);
    expect(left(done.state, "gone", T + 200)).toEqual({ state: done.state, admitted: [] });
  });

  it("lets a bot woken while it suspends wait behind its own suspend", () => {
    const s = cell([resident("m1", { phase: "suspending", generation: 3 }), resident("m2")]);
    const waited = admit(s, "m1", "message", null, SLEEP, T);
    expect(waited.admission).toEqual({ kind: "wait", ahead: 0 });
    expect(suspended(waited.state, "m1", T + 100).admitted).toEqual({ machine: "m1", generation: 4, why: "message", warm: null });
  });
});

describe("reports and sleep", () => {
  it("applies a report only for the current generation and a higher seq, and holds the lease unless idle", () => {
    const s = cell([resident("m1", { phase: "waking", generation: 3 })]);
    expect(reported(s, "m1", idleReport(2), SLEEP, T)).toMatchObject({ dropped: true, hold: null });
    const busy = reported(s, "m1", { ...idleReport(3, 5), busy: ["turn"] }, SLEEP, T);
    expect(busy).toMatchObject({ dropped: false, hold: T + HOLD_MS });
    expect(phases(busy.state)).toEqual({ m1: "running/3" });
    expect(reported(busy.state, "m1", idleReport(3, 5), SLEEP, T).dropped).toBe(true);
    const idle = reported(busy.state, "m1", idleReport(3, 6), SLEEP, T + 10);
    expect(idle).toMatchObject({ dropped: false, hold: null });
    expect(idle.state.residents.get("m1")!.idleSince).toBe(T + 10);
    expect(reported(idle.state, "m1", idleReport(3, 7), SLEEP, T + 20).state.residents.get("m1")!.idleSince).toBe(T + 10);
  });

  it("suspends each bot idle past the timeout, and the idlest others while the margin is short", () => {
    const s = cell(
      [
        resident("m1", { phase: "running", generation: 1, report: idleReport(1), idleSince: T - 10_000 }),
        resident("m2", { phase: "running", generation: 1, report: idleReport(1), idleSince: T - 2_000 }),
        resident("m3", { phase: "running", generation: 1, report: idleReport(1), idleSince: T - 1_000 }),
        resident("m4", { phase: "running", generation: 1, report: { ...idleReport(1), busy: ["turn"] } }),
      ],
      { runningLimit: 4, fillLine: 4, spares: 0, state: "open" },
    );
    expect(toSuspend(s, SLEEP, 0, T)).toEqual(["m1"]);
    expect(toSuspend(s, SLEEP, 1, T)).toEqual(["m1"]);
    expect(toSuspend(s, SLEEP, 2, T)).toEqual(["m1", "m2"]);
    expect(toSuspend(s, SLEEP, 1, T - 1)).toEqual(["m1"]);
    expect(toSuspend(s, SLEEP, 0, T - 1)).toEqual([]);
  });

  it("reconciles against what the provider runs: missing ones end, unknown ones count busy, waiters get freed slots", () => {
    const s = cell([
      resident("m1", { phase: "running", generation: 2, report: { ...idleReport(2), busy: ["turn"] } }),
      resident("m2", { phase: "waking", generation: 5, since: T - WAKE_SETTLE_MS + 1 }),
      resident("m3", { generation: 1 }),
      resident("m4", { generation: 8 }),
    ]);
    const waited = admit({ ...s, waiting: [] }, "m4", "message", null, SLEEP, T).state;
    const r = reconcile(waited, { names: ["m3"], running: 2, runningLimit: 2 }, T);
    expect(r.ended).toEqual([{ machine: "m1", generation: 2, at: T }]);
    expect(phases(r.state)).toEqual({ m1: "asleep/2", m2: "waking/5", m3: "running/2", m4: "asleep/8" });
    expect(r.admitted).toEqual([]);
    expect(r.drift).toBe(0);
    const later = reconcile(r.state, { names: ["m3"], running: 1, runningLimit: 2 }, T + WAKE_SETTLE_MS);
    expect(later.ended).toEqual([{ machine: "m2", generation: 5, at: T + WAKE_SETTLE_MS }]);
    expect(later.admitted).toEqual([{ machine: "m4", generation: 9, why: "message", warm: null }]);
    expect(reconcileEveryMs(later.state)).toBe(30_000);
    expect(reconcileEveryMs(cell([resident("m1")]))).toBe(600_000);
  });
});

describe("machines the pool does not hold", () => {
  it("counts Sprites running outside the pool as taken slots, so a wake waits instead of overcommitting", () => {
    const seen = reconcile(cell([resident("m1")]), { names: ["stray-a", "stray-b"], running: 2, runningLimit: 2 }, T);
    expect(seen.state.strays).toBe(2);
    expect(occupied(seen.state)).toBe(2);
    expect(admit(seen.state, "m1", "message", null, SLEEP, T).admission).toEqual({ kind: "wait", ahead: 0 });
  });

  it("frees a stray's slot once the provider stops running it", () => {
    const seen = reconcile(cell([resident("m1")]), { names: ["stray-a"], running: 1, runningLimit: 2 }, T);
    const gone = reconcile(seen.state, { names: [], running: 0, runningLimit: 2 }, T + 1);
    expect(gone.state.strays).toBe(0);
  });

  it("puts a wake the provider refused back asleep at the head of the line", () => {
    const go = admit(cell([resident("m1"), resident("m2")]), "m1", "message", "s1", SLEEP, T);
    expect(phases(go.state)).toEqual({ m1: "waking/1", m2: "asleep/0" });
    const back = refused({ ...go.state, waiting: [{ machine: "m2", why: "intent", warm: null, at: T - 5 }] }, "m1", "message", "s1", T + 1);
    expect(phases(back)).toEqual({ m1: "asleep/1", m2: "asleep/0" });
    expect(back.waiting.map((w) => [w.machine, w.warm])).toEqual([["m1", "s1"], ["m2", null]]);
  });
});
