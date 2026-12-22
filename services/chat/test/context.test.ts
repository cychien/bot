import { describe, expect, it } from "vitest";
import { type HarnessSession, type LogMessage, accepted, commitPage, planSwitch, prepareTurn, switchedTo, takeForTerminal, wrote } from "../src/context";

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
    expect(prepareTurn(null, log("x", "yyyyyyyyyy"), 4)).toEqual({ handoff: { kind: "seed", messages: [{ role: "bot", text: "yyyy", at: 101, via: "claude" }], omitted: 1, truncated: true }, through: 2 });
  });

  it("counts history excluded by the database window as well as the character budget", () => {
    const recent = log("one", "two", "three", "four").slice(2);
    expect(prepareTurn(null, recent, 10).handoff?.omitted).toBe(2);
    expect(prepareTurn(held(1), recent, 4).handoff?.omitted).toBe(2);
    expect(prepareTurn(held(4), recent, 4, true).handoff?.omitted).toBe(3);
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

describe("switchedTo", () => {
  const claude = [
    { value: "default", name: "Default (recommended)", description: "Opus 5.5 · For complex work", efforts: ["low", "high"] },
    { value: "sonnet", name: "Sonnet", description: "Sonnet 5.5 · Most efficient", efforts: ["low"] },
    { value: "opus", name: "Opus", description: "Opus 5.5 · For complex work", efforts: ["low", "high"] },
    { value: "fable", name: "Fable", description: "Fable 5.2 · For your toughest challenges", efforts: [] },
  ];
  const codex = [
    { value: "gpt-6.3-astra", name: "GPT-6.3-Astra", description: "Frontier coding model.", efforts: ["low"] },
    { value: "gpt-6.2-astra", name: "GPT-6.2-Astra", description: "Faster.", efforts: ["low"] },
  ];

  it("finds the option a TUI names, by Claude Code's /model name or a reply's id, or Codex's model id", () => {
    expect(switchedTo(claude, "Sonnet 5.5", null)).toBe("sonnet");
    expect(switchedTo(claude, "claude-fable-5-2", "sonnet")).toBe("fable");
    expect(switchedTo(claude, "claude-opus-5-5", "sonnet")).toBe("opus");
    expect(switchedTo(codex, "gpt-6.2-astra", null)).toBe("gpt-6.2-astra");
  });

  it("changes nothing when the tab already shows that model, and for a model it does not offer", () => {
    expect(switchedTo(claude, "claude-opus-5-5", null)).toBeNull();
    expect(switchedTo(claude, "Opus 5.5", "opus")).toBeNull();
    expect(switchedTo(codex, "gpt-6.3-astra", null)).toBeNull();
    expect(switchedTo(claude, "claude-haiku-5-5", "sonnet")).toBeNull();
  });
});

describe("planSwitch", () => {
  it("changes only the model on the same harness, moves an idle conversation now, and a running one after its turn", () => {
    expect(planSwitch("claude", "claude", true)).toEqual({ kind: "choice" });
    expect(planSwitch("claude", "codex", false)).toEqual({ kind: "switch" });
    expect(planSwitch("codex", "claude", true)).toEqual({ kind: "after-turn" });
  });
});

describe("one writer, and the terminal's pages", () => {
  it("opens a terminal only on a conversation that started and has no reply on its way, at the next epoch", () => {
    expect(takeForTerminal({ fresh: false, writerEpoch: 3 }, { running: false, waiting: false })).toEqual({ kind: "take", writerEpoch: 4 });
    expect(takeForTerminal({ fresh: true, writerEpoch: 0 }, { running: false, waiting: false })).toEqual({ kind: "refuse", reason: "This conversation has not started yet. Send it a message first, then open it in a terminal." });
    for (const turns of [{ running: true, waiting: false }, { running: false, waiting: true }]) {
      expect(takeForTerminal({ fresh: false, writerEpoch: 3 }, turns)).toEqual({ kind: "refuse", reason: "A reply is still on its way. Open the terminal once it is done." });
    }
  });

  it("commits the unseen messages of a page that follows the last, and tells a stale, a repeated, and a skipping page apart", () => {
    const m = (id: string) => ({ id, role: "bot" as const, text: id, at: 1 });
    const first = { writerEpoch: 2, paged: false, cursor: null, done: false };
    expect(commitPage(first, { writerEpoch: 2, after: "anything", cursor: "b", more: true, messages: [m("a"), m("b")] }, new Set(["a"])))
      .toEqual({ kind: "commit", messages: [m("b")], cursor: "b", done: false });
    const later = { writerEpoch: 2, paged: true, cursor: "b", done: false };
    expect(commitPage(later, { writerEpoch: 2, after: "b", cursor: "c", more: false, messages: [m("c")] }, new Set())).toEqual({ kind: "commit", messages: [m("c")], cursor: "c", done: true });
    expect(commitPage(later, { writerEpoch: 1, after: "b", cursor: "c", more: false, messages: [] }, new Set())).toEqual({ kind: "stale" });
    expect(commitPage({ ...later, done: true }, { writerEpoch: 2, after: "b", cursor: "c", more: false, messages: [] }, new Set())).toEqual({ kind: "stale" });
    expect(commitPage(later, { writerEpoch: 2, after: "a", cursor: "b", more: true, messages: [] }, new Set())).toEqual({ kind: "duplicate" });
    expect(commitPage(later, { writerEpoch: 2, after: "x", cursor: "y", more: true, messages: [] }, new Set())).toEqual({ kind: "resend", after: "b" });
  });
});
