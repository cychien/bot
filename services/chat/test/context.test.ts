import { describe, expect, it } from "vitest";
import { type HarnessSession, type LogMessage, accepted, planSwitch, prepareTurn, wrote } from "../src/context";

const held = (through: number, harness: "claude" | "codex" = "codex"): HarnessSession => ({ session: "s", harness, generation: 1, through, openedAt: 5 });
const log = (...texts: string[]): LogMessage[] => texts.map((text, i) => ({ contextSeq: i + 1, role: i % 2 ? "bot" : "owner", text, at: 100 + i, via: i % 2 ? "claude" : null }));

describe("prepareTurn", () => {
  it("adds nothing to a turn on a harness that has consumed everything, or to a new conversation", () => {
    expect(prepareTurn(held(4), log("a", "b", "c", "d"), 100)).toEqual({ handoff: null, through: 4 });
    expect(prepareTurn(null, [], 100)).toEqual({ handoff: null, through: 0 });
  });

  it("seeds a harness new to the conversation with what was consumed, and hands one that has it only what came after", () => {
    expect(prepareTurn(null, log("hi", "hello"), 100)).toEqual({
      handoff: { kind: "seed", messages: [{ role: "owner", text: "hi", at: 100, via: null }, { role: "bot", text: "hello", at: 101, via: "claude" }], omitted: 0 },
      through: 2,
    });
    expect(prepareTurn(held(2), log("hi", "hello", "more", "sure"), 100)).toEqual({
      handoff: { kind: "delta", messages: [{ role: "owner", text: "more", at: 102, via: null }, { role: "bot", text: "sure", at: 103, via: "claude" }], omitted: 0 },
      through: 4,
    });
  });

  it("keeps whole messages, the newest, within the budget, and counts what it left out", () => {
    expect(prepareTurn(null, log("aaaa", "bbbb", "cc", "dd"), 9)).toEqual({
      handoff: { kind: "seed", messages: [{ role: "bot", text: "bbbb", at: 101, via: "claude" }, { role: "owner", text: "cc", at: 102, via: null }, { role: "bot", text: "dd", at: 103, via: "claude" }], omitted: 1 },
      through: 4,
    });
    expect(prepareTurn(null, log("x", "yyyyyyyyyy"), 4)).toEqual({ handoff: { kind: "seed", messages: [{ role: "bot", text: "yyyy", at: 101, via: "claude" }], omitted: 1 }, through: 2 });
  });

  it("seeds a reseeded harness from the whole log even when it had consumed it, and an empty conversation with an empty seed", () => {
    expect(prepareTurn(held(2), log("a", "b"), 100, true)).toEqual({
      handoff: { kind: "seed", messages: [{ role: "owner", text: "a", at: 100, via: null }, { role: "bot", text: "b", at: 101, via: "claude" }], omitted: 0 },
      through: 2,
    });
    expect(prepareTurn(null, [], 100, true)).toEqual({ handoff: { kind: "seed", messages: [], omitted: 0 }, through: 0 });
  });
});

describe("consuming", () => {
  it("gives an accepted turn's message the next position and moves its harness through it", () => {
    expect(accepted(4, held(2), { session: "s", harness: "codex", handoffThrough: 4, hasMessage: true }, 9)).toEqual({ messageSeq: 5, contextSeq: 5, harness: held(5) });
    expect(accepted(0, null, { session: "s", harness: "claude", handoffThrough: 0, hasMessage: true }, 9)).toEqual({
      messageSeq: 1,
      contextSeq: 1,
      harness: { session: "s", harness: "claude", generation: 1, through: 1, openedAt: 9 },
    });
    expect(accepted(4, held(4), { session: "s", harness: "codex", handoffThrough: 4, hasMessage: false }, 9)).toEqual({ messageSeq: null, contextSeq: 4, harness: held(4) });
  });

  it("stops a harness at its handoff when something was said after the handoff was read, so its next turn carries it", () => {
    expect(accepted(5, held(2), { session: "s", harness: "codex", handoffThrough: 4, hasMessage: true }, 9)).toEqual({ messageSeq: 6, contextSeq: 6, harness: held(4) });
  });

  it("moves a writing harness through its own message, unless it had missed something", () => {
    expect(wrote(5, held(5, "claude"), "s", "claude", 9)).toEqual({ messageSeq: 6, harness: held(6, "claude") });
    expect(wrote(5, held(3, "claude"), "s", "claude", 9)).toEqual({ messageSeq: 6, harness: held(3, "claude") });
    expect(wrote(0, null, "s", "codex", 9)).toEqual({ messageSeq: 1, harness: { session: "s", harness: "codex", generation: 1, through: 1, openedAt: 9 } });
  });
});

describe("planSwitch", () => {
  it("changes only the model on the same harness, moves an idle conversation now, and a running one after its turn", () => {
    expect(planSwitch("claude", "claude", true)).toEqual({ kind: "choice" });
    expect(planSwitch("claude", "codex", false)).toEqual({ kind: "switch" });
    expect(planSwitch("codex", "claude", true)).toEqual({ kind: "after-turn" });
  });
});
