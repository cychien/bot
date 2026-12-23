import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { largeOf, readAhead } from "../src/readahead.ts";

test("reads the files through, the small ones first, and does without those that are gone", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "box-readahead-"));
  const read = new Map<string, number>();
  const open = fs.open;
  t.mock.method(fs, "open", async (path: string) => {
    const file = await open(path);
    read.set(basename(path), 0);
    t.mock.method(file, "read", async (chunk: Buffer, ...rest: [number, number, null]) => {
      const got = await Object.getPrototypeOf(file).read.call(file, chunk, ...rest);
      read.set(basename(path), read.get(basename(path))! + got.bytesRead);
      return got;
    });
    return file;
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const files = { large: 9_000_000, small: 10, medium: 1_500_000 };
  for (const [name, size] of Object.entries(files)) writeFileSync(join(dir, name), Buffer.alloc(size));
  const paths = [...Object.keys(files), "gone"].map((name) => join(dir, name));
  await readAhead(paths);
  assert.deepEqual([...read], [["small", files.small], ["medium", files.medium], ["large", files.large]]);
  read.clear();
  await readAhead(paths, true);
  assert.deepEqual([...read], [["small", files.small], ["medium", files.medium]], "a harness that runs needs little of a large one");
  assert.deepEqual(await largeOf(paths), [join(dir, "large")]);
});
