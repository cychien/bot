// What an unfinished turn's row says in each state of its bot, each line written out by hand.
import { describe, expect, it } from "vitest";
import type { BotView, TurnView } from "../src/clientwire";
import { progressOf } from "../web/src/progress";

const bot = { id: "brew", name: "Brew", state: "ready", online: false, paused: false } as BotView;
const step = { kind: "tool", id: "s1", name: "Read" } as unknown as TurnView["steps"][number];

function says(over: Partial<BotView>, state: TurnView["state"] = "queued", { running = 0, steps = false, writing = false } = {}) {
  const turn = { id: "c:1", bot: "brew", tab: "t", state, steps: [] } as TurnView;
  return progressOf({ ...bot, ...over }, { turn, steps: steps ? [step] : [] }, running, writing);
}

describe("an unfinished turn's row", () => {
  it("says what the bot does once it has the message, and only Thinking while it wakes", () => {
    expect(says({})).toEqual({ status: "Thinking" });
    expect(says({ online: true }, "started")).toEqual({ status: "Thinking" });
    expect(says({ online: true }, "started", { steps: true })).toEqual({ status: "Working" });
    expect(says({ online: true }, "started", { steps: true, writing: true })).toEqual({ status: "Writing" });
  });

  it("waits for a bot that cannot be reached, whatever it did last, until it is back", () => {
    const halted = { status: "Waiting for Brew", halted: "unreachable" };
    expect(says({ unreachable: true })).toEqual(halted);
    expect(says({ unreachable: true }, "queued", { running: 4 })).toEqual(halted);
    expect(says({ unreachable: true }, "started", { steps: true, writing: true })).toEqual(halted);
    expect(says({ unreachable: true, online: true })).toEqual({ status: "Thinking" });
  });

  it("keeps the words for what a message waits for otherwise", () => {
    expect(says({ paused: true })).toEqual({ status: "Paused", halted: "paused" });
    expect(says({ online: true }, "queued", { running: 4 })).toEqual({ status: "Waiting for 4 running sessions" });
    expect(says({ waiting: 1 })).toEqual({ status: "Waiting for your other bot" });
    expect(says({ waiting: 10, unreachable: true })).toEqual({ status: "Waiting for 10 other bots" });
  });
});
