// What the client says of a bot's worktrees, each line written out by hand.
import { describe, expect, it } from "vitest";
import type { WorktreeView } from "../src/clientwire";
import { deletionText, openPreview, worktreeState } from "../web/src/worktreeText";

const HOUR = 3600_000;
const now = Date.UTC(2026, 11, 25, 12);
const worktree = (over: Partial<WorktreeView> = {}): WorktreeView => ({ id: "w1", repo: "shop", name: "red-sale", tab: "t1", usedAt: now - 2 * HOUR, changes: 0, preview: null, ...over });

describe("a worktree", () => {
  it("says first that its chat is at work, then what was never committed, then when it was used", () => {
    expect(worktreeState(worktree({ changes: 3 }), true, now)).toBe("Working");
    expect(worktreeState(worktree({ changes: 3 }), false, now)).toBe("3 uncommitted");
    expect(worktreeState(worktree(), false, now)).toBe("Used 2h ago");
    expect(worktreeState(worktree({ usedAt: now - 20_000 }), false, now)).toBe("Used just now");
  });

  it("links its preview only while that preview runs", () => {
    const url = "https://draft-aaaaaaaaaaaa.example/pricing";
    expect(openPreview(worktree(), now)).toBeNull();
    expect(openPreview(worktree({ preview: { url, until: now + 1 } }), now)).toBe(url);
    expect(openPreview(worktree({ preview: { url, until: now } }), now)).toBeNull();
  });

  it("names what a delete takes with it", () => {
    expect([0, 1, 4].map((changes) => deletionText(worktree({ changes })))).toEqual([
      "This deletes the worktree. What was committed is kept.",
      "This deletes the worktree and 1 file that was never committed. What was committed is kept.",
      "This deletes the worktree and 4 files that were never committed. What was committed is kept.",
    ]);
  });
});
