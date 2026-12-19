import assert from "node:assert/strict";
import { test } from "node:test";
import { TurnTimings } from "../web/src/latency.ts";

test("turn timings distinguish acceptance from harness start, ignoring other turns and replay", () => {
  const timings = new TurnTimings();
  const turn = { id: "c:one", bot: "test", tab: "main:test", steps: [] };
  const marks = () => performance.getEntriesByType("measure").map((m) => m.name).filter((name) => name.startsWith("bucky.turn."));
  timings.start("one");
  timings.frame({ t: "event", seq: 1, kind: "turn", turn: { ...turn, id: "c:two", state: "started" } });
  for (const state of ["queued", "sent", "accepted", "started", "accepted", "started"] as const) {
    timings.frame({ t: "event", seq: 2, kind: "turn", turn: { ...turn, state } });
  }
  timings.frame({ t: "delta", turn: turn.id, bot: turn.bot, tab: turn.tab, text: "OK" });
  assert.deepEqual(marks(), ["bucky.turn.accepted", "bucky.turn.started", "bucky.turn.first_text"]);
  for (const mark of marks()) performance.clearMeasures(mark);
});

test("only reports a completed foreground turn once, with no message content", () => {
  const timings = new TurnTimings();
  const turn = { id: "c:one", bot: "test", tab: "main:test", steps: [] };
  const sent = { t: "sent", clientId: "one", message: {} };
  const reply = { t: "event", kind: "message", seq: 3, message: { role: "bot", turn: "c:one", text: "private reply" } };
  const submit = () => {
    timings.start("one");
    timings.frame(sent);
    for (const state of ["accepted", "started"]) timings.frame({ t: "event", seq: 2, kind: "turn", turn: { ...turn, state } });
  };
  submit();
  timings.reset();
  assert.equal(timings.frame(reply), undefined);
  submit();
  const report = timings.frame(reply);
  assert.equal(report?.clientId, "one");
  assert.equal(report?.timing.first_text, report?.timing.complete);
  assert.equal(report?.timing.first_tool, null);
  assert.ok(!JSON.stringify(report).includes("private"));
  assert.equal(timings.frame(reply), undefined);
});
