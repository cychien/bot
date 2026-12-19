import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { reportSql } from "./latency.mjs";

test("reports nearest-rank percentiles only for the requested account, bot, window and process", () => {
  const db = new DatabaseSync(":memory:");
  for (const file of ["0001_events", "0002_account_bot"]) db.exec(readFileSync(new URL(`../migrations/${file}.sql`, import.meta.url), "utf8"));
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
