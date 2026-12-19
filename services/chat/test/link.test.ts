import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LinkStatus, type LinkState, OFFLINE_AFTER_MS } from "../web/src/linkStatus";

describe("what the page says about its link", () => {
  let states: LinkState[];
  let status: LinkStatus;

  beforeEach(() => {
    vi.useFakeTimers();
    states = [];
    status = new LinkStatus((s) => states.push(s));
    status.connecting();
    status.opened();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("does not say it is offline when a dropped link comes back quickly, as after a server restart", () => {
    status.dropped();
    vi.advanceTimersByTime(500);
    status.connecting();
    status.opened();
    vi.advanceTimersByTime(OFFLINE_AFTER_MS);
    expect(states).toEqual(["connecting", "open", "connecting", "connecting", "open"]);
  });

  it("says it is offline once a dropped link stays down, and stays offline through each retry until it opens", () => {
    status.dropped();
    vi.advanceTimersByTime(500);
    status.connecting();
    status.dropped();
    vi.advanceTimersByTime(OFFLINE_AFTER_MS - 500);
    expect(states.slice(2)).toEqual(["connecting", "connecting", "connecting", "offline"]);
    status.connecting();
    status.dropped();
    expect(states.at(-1)).toBe("offline");
    status.opened();
    status.dropped();
    expect(states.slice(-2)).toEqual(["open", "connecting"]);
  });

  it("forgets a pending offline once signed out", () => {
    status.dropped();
    status.signedOut();
    vi.advanceTimersByTime(OFFLINE_AFTER_MS);
    expect(states.slice(2)).toEqual(["connecting", "signed-out"]);
  });
});
