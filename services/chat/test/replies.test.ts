import { describe, expect, it } from "vitest";
import { MAX_TRIES, NO_ANSWER_TEXT, type Outbox, WORKING_TEXT, nextPost, posted, replyChanged } from "../src/replies";

const turn = { id: "e:brew-site:ask:Ev1", bot: "brew-site", target: { connection: "slack", ref: '{"channel":"C9","thread":"1.2"}' } };

describe("a reply mirrored to its thread", () => {
  it("starts with a working note, edits at most once a second, and ends with the answer", () => {
    let row = replyChanged(null, turn, "", false, 0);
    expect([row.text, row.due, nextPost(row, 0)]).toEqual([WORKING_TEXT, 0, { phase: "start", text: WORKING_TEXT }]);
    row = posted(row, { phase: "start", text: WORKING_TEXT }, { handle: "ts1" }, 100);
    expect([row.handle, row.posted, nextPost(row, 100)]).toEqual(["ts1", WORKING_TEXT, null]);

    row = replyChanged(row, turn, "Water them", false, 300);
    expect([row.due, nextPost(row, 300), nextPost(row, 1100)]).toEqual([1100, null, { phase: "update", text: "Water them" }]);
    row = posted(row, { phase: "update", text: "Water them" }, { handle: "ts1" }, 1100);
    row = replyChanged(row, turn, "Water them at dusk.", false, 1200);
    row = replyChanged(row, turn, "Water them at dusk, deeply.", true, 1300);
    expect([row.state, row.due, nextPost(row, 1300)]).toEqual(["final", 1300, { phase: "final", text: "Water them at dusk, deeply." }]);
    row = posted(row, { phase: "final", text: "Water them at dusk, deeply." }, { handle: "ts1" }, 1400);
    expect([row.state, nextPost(row, 9999)]).toEqual(["settled", null]);
    expect(replyChanged(row, turn, "late delta", false, 2000)).toBe(row);
  });

  it("says the run stopped when it finished with nothing to say, and keeps a later delta from undoing the end", () => {
    const row = replyChanged(null, turn, "", true, 0);
    expect([row.text, row.state, nextPost(row, 0)]).toEqual([NO_ANSWER_TEXT, "final", { phase: "final", text: NO_ANSWER_TEXT }]);
    expect(replyChanged(row, turn, "more", false, 10)).toBe(row);
  });

  it("backs off a failed post, keeps trying while the run writes, and gives up on the answer after the last try", () => {
    let row: Outbox = replyChanged(null, turn, "", false, 0);
    row = posted(row, { phase: "start", text: WORKING_TEXT }, { error: "ratelimited" }, 0);
    expect([row.tries, row.due, row.state]).toEqual([1, 1000, "pending"]);
    row = posted(row, { phase: "start", text: WORKING_TEXT }, { error: "ratelimited" }, 1000);
    expect([row.tries, row.due]).toEqual([2, 3000]);
    for (let i = 2; i < 12; i++) row = posted(row, { phase: "start", text: WORKING_TEXT }, { error: "ratelimited" }, 0);
    expect([row.tries, row.state, row.due]).toEqual([12, "pending", 60_000]);
    row = replyChanged(row, turn, "Done.", true, 0);
    for (let i = 0; i < MAX_TRIES; i++) row = posted(row, { phase: "final", text: "Done." }, { error: "ratelimited" }, 0);
    expect([row.tries, row.state, nextPost(row, 1e9)]).toEqual([8, "settled", null]);
  });

  it("posts the answer itself when the run finished before its start went out", () => {
    let row = replyChanged(null, turn, "", false, 0);
    row = replyChanged(row, turn, "Done.", true, 5);
    expect(nextPost(row, 5)).toEqual({ phase: "final", text: "Done." });
    row = posted(row, { phase: "final", text: "Done." }, { handle: "ts1" }, 6);
    expect([row.state, row.handle]).toEqual(["settled", "ts1"]);
  });
});
