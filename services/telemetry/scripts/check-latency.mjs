import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { reportSql } from "./latency.mjs";

function database() {
  const db = new DatabaseSync(":memory:");
  for (const file of ["0001_events", "0002_account_bot"]) db.exec(readFileSync(new URL(`../migrations/${file}.sql`, import.meta.url), "utf8"));
  return db;
}

test("reports nearest-rank percentiles only for the requested account, bot, window and process", () => {
  const db = database();
  const add = db.prepare("INSERT INTO events (account, bot, machine, source, event, ts, received, success, attrs, duration_ms) VALUES (?, ?, 'machine', 'desk', 'chat.browser', ?, 1, 1, ?, ?)");
  const now = Date.now();
  for (let i = 1; i <= 20; i++) {
    const attrs = JSON.stringify({ process: "reused", started_ms: i, first_text_ms: i * 2 });
    add.run("owner", "test", now, attrs, i * 3);
    add.run("owner", "another", now, attrs, i);
    add.run("aaaaaaaaaaaaaaaa", "test", now, attrs, i);
    add.run("owner", "test", now - 72 * 3600_000, attrs, i);
  }
  add.run("owner", "test", now, JSON.stringify({ process: "unknown" }), 1);
  const rows = db.prepare(reportSql("owner", "test", 24)).all();
  const phase = (name) => rows.find((r) => r.phase === name && r.mode === "reused");
  assert.equal(phase("started").samples, 20);
  assert.equal(phase("first_text").p50_ms, 20);
  assert.equal(phase("start_to_text").p95_ms, 19);
  assert.equal(phase("total").p95_ms, 57);
  assert.equal(phase("first_tool"), undefined);
  assert.equal(rows.filter((r) => r.mode === "unknown").length, 1);
  assert.throws(() => reportSql("owner", "test' OR 1", 24));
  assert.throws(() => reportSql("owner", "test", 169));
  db.close();
});

test("pairs each browser timing with its own turn before computing path percentiles", () => {
  const db = database();
  const now = Date.now();
  const add = db.prepare("INSERT INTO events (account, bot, machine, source, event, ts, received, success, attrs) VALUES ('owner', ?, ?, 'desk', ?, ?, 1, 1, ?)");
  const emit = (id, event, attrs, bot = "test", machine = "local") =>
    add.run(bot, machine, event, now, JSON.stringify({ process: "reused", sample: id, ...attrs }));
  const turn = { sent_ms: 5, started_ms: 90, box_started_ms: 15, box_first_text_ms: 700 };
  const browser = { started_ms: 340, first_text_ms: 990 };
  emit("a", "chat.browser", browser);
  emit("b", "chat.turn", { ...turn, box_first_text_ms: 1100 });
  emit("a", "chat.turn", turn);
  emit("b", "chat.browser", { ...browser, first_text_ms: 1200 });
  emit("c", "chat.turn", turn);
  emit("c", "chat.browser", browser, "other");
  emit("c", "chat.browser", browser, "test", "other-machine");
  for (const extra of [{ replayed: true }, { sample: null }, { sample: "" }]) {
    emit("ignored", "chat.turn", { ...turn, ...extra });
    emit("ignored", "chat.browser", { ...browser, ...extra });
  }
  emit("duplicate", "chat.turn", turn);
  emit("duplicate", "chat.browser", browser);
  emit("duplicate", "chat.browser", browser);
  const paths = db.prepare(reportSql("owner", "test", 24)).all().filter((r) => r.event === "chat.path");
  assert.deepEqual(paths.map((r) => [r.phase, r.samples, r.p50_ms, r.p95_ms]), [
    ["browser_desk_start", 2, 250, 250],
    ["desk_box_start", 2, 70, 70],
    ["outside_box_first_text", 2, 100, 290],
  ]);
  db.close();
});
