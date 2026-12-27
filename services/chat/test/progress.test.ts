// What an unfinished turn's row says in each state of its bot, each line written out by hand.
import { describe, expect, it } from "vitest";
import type { BotView, TurnView } from "../src/clientwire";
import { progressOf, startsAgain } from "../web/src/progress";

const bot = { id: "brew", name: "Brew", state: "ready", online: false, paused: false } as BotView;
const step = { kind: "tool", id: "s1", name: "Read" } as unknown as TurnView["steps"][number];

const THINKING = { status: "Thinking", quiet: true };

function says(over: Partial<BotView>, state: TurnView["state"] = "queued", { running = 0, steps = false, writing = false, offline = false, lost = false, ...more }: { running?: number; steps?: boolean; writing?: boolean; offline?: boolean; lost?: boolean } & Pick<Partial<TurnView>, "stalled" | "stopping" | "retrying"> = {}) {
  const turn = { id: "c:1", bot: "brew", tab: "t", state, ...more, steps: [] } as TurnView;
  return progressOf({ ...bot, ...over }, { turn, steps: steps ? [step] : [] }, running, writing, { offline, lost });
}

describe("an unfinished turn's row", () => {
  it("shows a requested retry until the bot reconnects without hiding Stop or limits", () => {
    const retrying = { retrying: true } as const;
    expect(says({ unreachable: true }, "started", retrying)).toEqual({ status: "Trying to reach Brew", halted: "reconnecting" });
    expect(says({ online: true }, "started", retrying)).toEqual(THINKING);
    expect(says({}, "started", { ...retrying, stopping: true }).status).toMatch(/Stopping/);
    expect(says({ paused: true }, "started", retrying).halted).toBe("paused");
    expect(says({ queued: true }, "started", retrying).status).toBe("Waiting for a free computer");
    expect(says({}, "started", { ...retrying, offline: true }).halted).toBe("offline");
  });

  it("says what the bot does once it has the message, and only Thinking while it wakes", () => {
    expect(says({})).toEqual(THINKING);
    expect(says({ online: true }, "started")).toEqual(THINKING);
    expect(says({ online: true }, "started", { steps: true })).toEqual({ status: "Looking through files" });
    expect(says({ online: true }, "started", { steps: true, writing: true })).toEqual({ status: "Writing", quiet: true });
  });

  it("waits for a bot that cannot be reached, whatever it did last, until it is back", () => {
    const halted = { status: "Waiting for Brew", halted: "unreachable" };
    expect(says({ unreachable: true })).toEqual(halted);
    expect(says({ unreachable: true }, "queued", { running: 4 })).toEqual(halted);
    expect(says({ unreachable: true }, "started", { steps: true, writing: true })).toEqual(halted);
    expect(says({ unreachable: true, online: true })).toEqual(THINKING);
  });

  it("says it reconnects while the bot has the turn and no way to its model or to here, whatever it did last", () => {
    const reconnecting = { status: "Reconnecting", halted: "reconnecting" };
    for (const state of ["accepted", "started"] as const) {
      expect(says({ online: true }, state, { stalled: "unreachable" })).toEqual(reconnecting);
      expect(says({}, state, { lost: true, steps: true, writing: true })).toEqual(reconnecting);
    }
    expect(says({ online: true }, "started", { stalled: "busy", steps: true })).toEqual({ status: "The model is busy, trying again", halted: "busy" });
    expect(says({ unreachable: true }, "started", { lost: true, stalled: "unreachable" })).toEqual({ status: "Waiting for Brew", halted: "unreachable" });
    expect(says({}, "queued", { lost: true })).toEqual(THINKING);
    expect(says({}, "sent", { lost: true })).toEqual(THINKING);
  });

  it("takes a bot that may go on after a pause or a wait in line for one that starts, until it is back", () => {
    for (const held of [{ paused: true }, { paused: true, alone: true }, { waiting: 2 }, { queued: true }] as Partial<BotView>[]) {
      expect(startsAgain(false, { ...bot, ...held })).toBe(true);
    }
    expect(startsAgain(true, bot)).toBe(true);
    expect(startsAgain(true, { ...bot, online: true })).toBe(false);
    expect(startsAgain(false, bot)).toBe(false);
  });

  it("tells a device without a network that the work goes on without it, if any does", () => {
    expect(says({ online: true }, "started", { offline: true, writing: true })).toEqual({ status: "You’re offline. Brew keeps working", halted: "offline" });
    expect(says({ unreachable: true }, "queued", { offline: true })).toEqual({ status: "You’re offline", halted: "offline" });
  });

  it("shows a Stop at once, and what it waits for when the bot cannot hear of it", () => {
    expect(says({ online: true }, "started", { stopping: true, writing: true, stalled: "unreachable" })).toEqual({ status: "Stopping" });
    expect(says({}, "started", { stopping: true })).toEqual({ status: "Stopping once Brew is back", halted: "reconnecting" });
    expect(says({ unreachable: true }, "started", { stopping: true, lost: true })).toEqual({ status: "Stopping once Brew is back", halted: "unreachable" });
  });

  it("keeps the words for what a message waits for otherwise", () => {
    const paused = { status: "Out of compute hours", halted: "paused" };
    expect(says({ paused: true })).toEqual(paused);
    expect(says({ paused: true, unreachable: true }, "started", { steps: true, writing: true })).toEqual(paused);
    expect(says({ paused: true, online: true }, "started", { steps: true })).toEqual({ status: "Looking through files" });
    expect(says({ paused: true, alone: true }, "started", { steps: true })).toEqual({ status: "Paused", halted: "alone" });
    expect(says({ queued: true })).toEqual({ status: "Waiting for a free computer" });
    expect(says({ waiting: 3 }, "started", { steps: true })).toEqual({ status: "Waiting for 3 other bots" });
    expect(says({ online: true }, "queued", { running: 4 })).toEqual({ status: "Waiting for 4 running sessions" });
    expect(says({ waiting: 1 })).toEqual({ status: "Waiting for your other bot" });
    expect(says({ waiting: 10, unreachable: true })).toEqual({ status: "Waiting for 10 other bots" });
  });
});
