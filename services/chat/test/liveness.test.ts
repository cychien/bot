import { describe, expect, it } from "vitest";
import { confirmIdle, interacted, livenessReport } from "../src/liveness";

const idle = { turns: 0, box: [], interactedAt: null, workDueAt: null };

describe("the Desk's liveness report", () => {
  it("merges the Desk's turns with the box's own reasons, sorted, and counts seq on", () => {
    expect(livenessReport({ ...idle, turns: 2, box: ["session", "land"] }, 3, null)).toEqual({ generation: 3, seq: 1, busy: ["land", "session", "turn"], interactedAt: null, workDueAt: null });
  });

  it("says nothing new as nothing, and a new generation as a report", () => {
    const first = livenessReport({ ...idle, turns: 1 }, 1, null)!;
    expect(livenessReport({ ...idle, turns: 3 }, 1, first)).toBe(null);
    expect(livenessReport({ ...idle, turns: 1 }, 2, first)).toEqual({ generation: 2, seq: 2, busy: ["turn"], interactedAt: null, workDueAt: null });
    expect(livenessReport({ ...idle, interactedAt: 50 }, 1, first)).toEqual({ generation: 1, seq: 2, busy: [], interactedAt: 50, workDueAt: null });
  });
});

describe("confirming a bot idle before the pool suspends it", () => {
  const last = { generation: 4, seq: 7, busy: [], interactedAt: 100, workDueAt: null };

  it("fences a bot still as idle as last reported", () => {
    expect(confirmIdle({ ...idle, interactedAt: 100 }, 4, 4, last)).toBe("fenced");
  });

  it("keeps one with a turn, box work, or a newer interaction", () => {
    expect(confirmIdle({ ...idle, turns: 1, interactedAt: 100 }, 4, 4, last)).toBe("busy");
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
