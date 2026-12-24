import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { type CheckAnswer, type CheckAsk, Checks } from "../src/checks.ts";

function machine(times: { tryMs?: number; againMs?: number } = {}) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "box-checks-")));
  const answers: CheckAnswer[] = [];
  let changes = 0;
  const checks = new Checks({
    cwd,
    env: async () => ({ PATH: process.env.PATH, OUT: cwd, GREETING: "hello" }),
    answer: (answer) => answers.push(answer),
    changed: () => changes++,
    againMs: 1,
    ...times,
  });
  const run = async (script: string, ask: Partial<CheckAsk> = {}): Promise<CheckAnswer> => {
    await checks.run({ t: "check", id: `r:brew:tickets:${answers.length}@0`, script, state: "", ...ask });
    return answers.at(-1)!;
  };
  return { cwd, checks, answers, run, changes: () => changes };
}

const running = (pid: string) => {
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch {
    return false;
  }
};

describe("a check", () => {
  test("runs in the project folder with the bot's environment, and answers what it printed and the state it left", async () => {
    const m = machine();
    const script = 'pwd; echo "$GREETING $TZ $(cat "$STATE_FILE") ${EVENT_FILE-none}"; echo a note >&2; printf 5 > "$STATE_FILE"';
    assert.deepEqual(await m.run(script, { id: "r:brew:tickets:1@0", state: "4", timezone: "Asia/Taipei" }), {
      t: "checked", id: "r:brew:tickets:1@0", output: `${m.cwd}\nhello Asia/Taipei 4 none\n`, state: "5",
    });
  });

  test("is written in any language its first line names, and reads the event that set a rule off", async () => {
    const m = machine();
    const script = '#!/usr/bin/env node\nconst event = JSON.parse(require("node:fs").readFileSync(process.env.EVENT_FILE, "utf8"));\nif (event.text.includes("broken")) console.log(event.from.name);';
    assert.equal((await m.run(script, { event: JSON.stringify({ text: "the form is broken", from: { name: "Max" } }) })).output, "Max\n");
    assert.equal((await m.run(script, { event: JSON.stringify({ text: "hello", from: { name: "Max" } }) })).output, "");
    assert.equal((await m.run("#!/bin/bash -e\necho one; false; echo two")).error, "It ended with exit code 1.");
  });

  test("keeps the state it was given when it leaves it alone, and none when it deletes it", async () => {
    const m = machine();
    assert.equal((await m.run("true", { state: "seen: 4" }) as { state: string }).state, "seen: 4");
    assert.equal((await m.run('rm "$STATE_FILE"', { state: "seen: 4" }) as { state: string }).state, "");
  });

  test("is tried once more when it fails, from the state it began with", async () => {
    const m = machine();
    const flaky = 'echo "$(cat "$STATE_FILE")" >> "$OUT/tries"; echo half > "$STATE_FILE"; [ "$(wc -l < "$OUT/tries")" -gt 1 ] || exit 3; echo found';
    const answer = await m.run(flaky, { state: "4" });
    assert.deepEqual([answer.output, answer.error], ["found\n", undefined]);
    assert.equal(readFileSync(join(m.cwd, "tries"), "utf8"), "4\n4\n");
  });

  test("says how it failed, with the end of what it printed and its errors last", async () => {
    const m = machine();
    assert.deepEqual(await m.run("echo looking; echo 'no such host' >&2; exit 6", { id: "x@0" }), {
      t: "checked", id: "x@0", output: "looking\nno such host", error: "It ended with exit code 6.",
    });
    assert.equal((await m.run("#!/no/such/program\n1")).error, "It could not start (ENOENT).");
    assert.equal((await m.run("kill -9 $$")).error, "It was killed (SIGKILL).");
    assert.equal((await m.run(`head -c 16001 /dev/zero | tr '\\0' x > "$STATE_FILE"`)).error, "It left more than 16,000 characters in its state file.");
    const long = await m.run("seq 1 20000; exit 1");
    assert.ok(long.output.length <= 4_000 && long.output.endsWith("\n20000"));
  });

  test("is stopped with all it started when it takes too long, and not tried again", async () => {
    const m = machine({ tryMs: 300 });
    const answer = await m.run('sleep 60 & echo $! > "$OUT/child"; echo x >> "$OUT/tries"; echo waiting; wait');
    assert.match(answer.error!, /^It was stopped after/);
    assert.equal(answer.output, "waiting");
    assert.equal(readFileSync(join(m.cwd, "tries"), "utf8"), "x\n");
    await pause(50);
    assert.equal(running(readFileSync(join(m.cwd, "child"), "utf8")), false);
  });

  test("ends without waiting for what it left running, which ends with it", async () => {
    const m = machine();
    const from = Date.now();
    const answer = await m.run('sleep 60 & echo $! > "$OUT/child"; echo done');
    assert.deepEqual([answer.output, answer.error], ["done\n", undefined]);
    assert.ok(Date.now() - from < 5_000);
    assert.equal(running(readFileSync(join(m.cwd, "child"), "utf8")), false);
  });

  test("cuts what it prints to what a run can read", async () => {
    const { output } = await machine().run("yes 😀 | head -c 200000");
    assert.ok(output.length <= 16_000 && output.endsWith("…"));
    assert.doesNotMatch(output, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    assert.equal((await machine().run("printf 'a\\0b'")).output, "ab");
  });

  test("leaves nothing of itself on the disk", async () => {
    const own = () => readdirSync(tmpdir()).filter((name) => name.startsWith("bucky-check-"));
    const before = own();
    const m = machine();
    await m.run("true");
    await m.run("exit 1");
    assert.deepEqual(own(), before);
  });
});

describe("a machine's checks", () => {
  test("run once however often the Desk asks, and answer again what they came to", async () => {
    const m = machine();
    const ask: CheckAsk = { t: "check", id: "x@0", script: 'echo x >> "$OUT/tries"; sleep 0.1; echo found', state: "" };
    const first = m.checks.run(ask);
    assert.equal(m.checks.busy(), true);
    await m.checks.run(ask);
    assert.equal(m.answers.length, 0);
    await first;
    await m.checks.run(ask);
    assert.deepEqual(m.answers.map((a) => a.output), ["found\n", "found\n"]);
    assert.equal(readFileSync(join(m.cwd, "tries"), "utf8"), "x\n");
    assert.equal(m.checks.busy(), false);
    assert.equal(m.changes(), 2);
  });

  test("run a few at a time", async () => {
    const m = machine();
    writeFileSync(join(m.cwd, "log"), "");
    const script = 'echo + >> "$OUT/log"; sleep 0.2; echo - >> "$OUT/log"';
    await Promise.all(Array.from({ length: 9 }, (_, i) => m.checks.run({ t: "check", id: `x${i}@0`, script, state: "" })));
    let now = 0;
    let most = 0;
    for (const mark of readFileSync(join(m.cwd, "log"), "utf8").trim().split("\n")) most = Math.max(most, (now += mark === "+" ? 1 : -1));
    assert.equal(m.answers.length, 9);
    assert.equal(most, 4);
  });
});
