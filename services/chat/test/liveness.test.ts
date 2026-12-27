import { describe, expect, it } from "vitest";
import { confirmIdle, interacted, livenessReport } from "../src/liveness";

const idle = { turns: 0, lost: false, asks: 0, checks: 0, box: [], interactedAt: null, answeredAt: null, workDueAt: null, freezable: false };

describe("the Desk's liveness report", () => {
  it("merges the Desk's turns with the box's own reasons, sorted, and counts seq on", () => {
    expect(livenessReport({ ...idle, turns: 2, box: ["session", "land"] }, 3, null)).toEqual({ generation: 3, seq: 1, busy: ["land", "session", "turn"], interactedAt: null, answeredAt: null, workDueAt: null });
  });

  it("names the turns of a box that is lost apart from work, which alone its account pays for", () => {
    expect(livenessReport({ ...idle, lost: true }, 3, null)).toMatchObject({ busy: ["lost"] });
  });

  it("says nothing new as nothing, and a new generation as a report", () => {
    const first = livenessReport({ ...idle, turns: 1 }, 1, null)!;
    expect(livenessReport({ ...idle, turns: 3 }, 1, first)).toBe(null);
    expect(livenessReport({ ...idle, turns: 1 }, 2, first)).toEqual({ generation: 2, seq: 2, busy: ["turn"], interactedAt: null, answeredAt: null, workDueAt: null });
    expect(livenessReport({ ...idle, interactedAt: 50 }, 1, first)).toEqual({ generation: 1, seq: 2, busy: [], interactedAt: 50, answeredAt: null, workDueAt: null });
  });

  it("tells of an answer still in front, and of nobody having it in front any more", () => {
    const answered = livenessReport({ ...idle, answeredAt: 70 }, 1, livenessReport({ ...idle, turns: 1 }, 1, null))!;
    expect(answered).toMatchObject({ seq: 2, busy: [], answeredAt: 70 });
    expect(livenessReport({ ...idle, answeredAt: 70 }, 1, answered)).toBe(null);
    expect(livenessReport(idle, 1, answered)).toMatchObject({ seq: 3, answeredAt: null });
  });

  it("carries that the machine may be frozen, which is no news by itself, as a closed link says nothing of it", () => {
    const freezable = livenessReport({ ...idle, freezable: true }, 1, null)!;
    expect(freezable).toMatchObject({ freezable: true });
    expect(livenessReport(idle, 1, freezable)).toBe(null);
  });

  it("tells how long the bot may work alone once its owner picked that, and each time they pick anew", () => {
    const picked = livenessReport({ ...idle, aloneMs: 7 }, 1, livenessReport(idle, 1, null))!;
    expect(picked).toMatchObject({ seq: 2, aloneMs: 7 });
    expect(livenessReport({ ...idle, aloneMs: 7 }, 1, picked)).toBe(null);
    expect(livenessReport({ ...idle, aloneMs: null }, 1, picked)).toMatchObject({ seq: 3, aloneMs: null });
    expect(livenessReport(idle, 1, null)).not.toHaveProperty("aloneMs");
  });

  it("reads the last report of a Desk from before answers were told as one with none", () => {
    expect(livenessReport(idle, 1, { generation: 1, seq: 4, busy: [], interactedAt: null, workDueAt: null })).toBe(null);
  });
});

describe("confirming a bot idle before the pool suspends it", () => {
  const last = { generation: 4, seq: 7, busy: [], interactedAt: 100, workDueAt: null };

  it("fences a bot still as idle as last reported", () => {
    expect(confirmIdle({ ...idle, interactedAt: 100 }, 4, 4, last)).toBe("fenced");
  });

  it("keeps one with a turn, box work, or a newer interaction", () => {
    expect(confirmIdle({ ...idle, turns: 1, interactedAt: 100 }, 4, 4, last)).toBe("busy");
    expect(confirmIdle({ ...idle, asks: 1, interactedAt: 100 }, 4, 4, last)).toBe("busy");
    expect(confirmIdle({ ...idle, checks: 1, interactedAt: 100 }, 4, 4, last)).toBe("busy");
    expect(confirmIdle({ ...idle, box: ["session"], interactedAt: 100 }, 4, 4, last)).toBe("busy");
    expect(confirmIdle({ ...idle, interactedAt: 101 }, 4, 4, last)).toBe("busy");
  });

  it("keeps one the pool asks about by an earlier awake stretch", () => {
    expect(confirmIdle({ ...idle, interactedAt: 100 }, 3, 4, last)).toBe("busy");
  });
});

describe("an interaction", () => {
  it("never moves the last one back", () => {
    expect(interacted(null, 5)).toBe(5);
    expect(interacted(9, 5)).toBe(9);
    expect(interacted(5, 9)).toBe(9);
  });
});
