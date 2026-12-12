import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { Jail, LINE_MAX } from "../src/preview/jail.ts";

test("a task's output keeps its last lines, each cut to LINE_MAX, however long a line it writes", async () => {
  const spawner = (() => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), stdin: null, kill: () => true });
    setImmediate(() => {
      child.stdout.write("first\n");
      for (let i = 0; i < 1000; i++) child.stdout.write("x".repeat(10_000));
      child.stdout.end();
      child.stderr.end();
      child.emit("exit", 0);
      child.emit("close", 0);
    });
    return child;
  }) as never;
  const ran = await new Jail("/jail.sh", mkdtempSync(join(tmpdir(), "tasks-")), spawner).run({ v: 1, kind: "inspect", service: "s-pr-1" as never });
  assert.equal(ran.code, 0);
  assert.equal(ran.lines[0], "first");
  assert.equal(ran.lines[1]!.length, LINE_MAX);
});
