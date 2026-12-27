import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { SMALL_FILE_MAX_BYTES, type AttachmentRef } from "../../chat/src/wire.ts";
import { openReplyFile } from "../src/attachments.ts";
import { Downloads } from "../src/downloads.ts";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "owner-download-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = { home: join(root, "home"), project: { dir: root, name: "brew" }, desk: new URL("wss://chat.example.com"), botToken: "bot-1" };
  const name = "movie.mp4";
  const file = (): AttachmentRef => ({
    key: `att/brew/${crypto.randomUUID()}/${name}`, name, size: SMALL_FILE_MAX_BYTES + 1, mime: "video/mp4",
  });
  const downloads = new Downloads(config);
  let requests = 0;
  const fetcher: typeof fetch = async () => {
    requests++;
    return new Response(new Uint8Array(SMALL_FILE_MAX_BYTES + 1));
  };
  const open = async (attachment: AttachmentRef, cache = downloads) => {
    const answer = await openReplyFile(config, { ok: true, text: "", attachment }, fetcher, cache);
    assert.equal(answer.ok, true, answer.text);
    const { path, temporary } = JSON.parse(answer.text);
    assert.equal(temporary, true);
    return path as string;
  };
  return { config, downloads, file, open, requests: () => requests };
}

const later = Date.now() + 48 * 60 * 60_000;

test("a large owner file requires a live turn, shares its download only inside that turn and is cleaned up on finish", async t => {
  const { config, downloads, file } = fixture(t);
  const attachment = file();
  const fileGrant = { token: crypto.randomUUID(), deadline: Date.now() + 60_000 };
  const answer = { ok: true, text: "", attachment, fileGrant };
  let fetches = 0;
  const fetcher: typeof fetch = async (_, init) => {
    fetches++;
    assert.equal(new Headers(init?.headers).get("x-bucky-file-grant"), fileGrant.token);
    return new Response(new Uint8Array(attachment.size));
  };
  const open = (signal?: AbortSignal) => openReplyFile(config, answer, fetcher, downloads, signal);
  assert.equal((await open()).ok, false);
  assert.equal((await open(AbortSignal.abort())).ok, false);
  const first = new AbortController();
  const second = new AbortController();
  t.after(() => second.abort());
  const [a, b, c] = await Promise.all([open(first.signal), open(first.signal), open(second.signal)]);
  assert.equal(a.ok, true, a.text);
  assert.equal(a.text, b.text);
  assert.equal(c.ok, true, c.text);
  assert.notEqual(a.text, c.text);
  assert.ok(!a.text.includes(fileGrant.token));
  assert.equal(fetches, 2);
  const { path } = JSON.parse(a.text);
  assert.ok(existsSync(path));
  first.abort();
  for (let tries = 0; tries < 100 && existsSync(path); tries++) await delay(10);
  assert.ok(!existsSync(path));
  assert.ok(existsSync(JSON.parse(c.text).path));
});

test("the end of its turn aborts an in-progress fetch", async t => {
  const { config, downloads, file } = fixture(t);
  const fileGrant = { token: crypto.randomUUID(), deadline: Date.now() + 60_000 };
  const controller = new AbortController();
  const fetcher: typeof fetch = async (_, init) => {
    controller.abort();
    init?.signal?.throwIfAborted();
    throw new Error("fetch was not cancelled");
  };
  const result = await openReplyFile(config, { ok: true, text: "", attachment: file(), fileGrant }, fetcher, downloads, controller.signal);
  assert.equal(result.ok, false);
  assert.match(result.text, /abort/i);
});

test("large files are fetched once across overlapping reads and restarts, without overwriting edits", async t => {
  const { config, file, open, requests } = fixture(t);
  const ref = file();
  const [first, again] = await Promise.all([open(ref), open(ref)]);
  assert.equal(first, again);
  const restarted = new Downloads(config);
  assert.equal(await open(ref, restarted), first);
  assert.equal(requests(), 1);
  writeFileSync(first, "edited");
  const next = await open(ref, restarted);
  assert.notEqual(next, first);
  assert.equal(requests(), 2);
  const beside = join(dirname(next), "mine.txt");
  writeFileSync(beside, "mine");
  await restarted.sweep(AbortSignal.abort(), later);
  assert.ok(existsSync(next));
  await restarted.sweep(new AbortController().signal, later);
  assert.ok(!existsSync(next));
  assert.equal(readFileSync(beside, "utf8"), "mine");
  assert.equal(readFileSync(first, "utf8"), "edited");
});

test("cleanup leaves edited copies and redirected directories alone", async t => {
  const { downloads, file, open } = fixture(t);
  const edited = await open(file());
  writeFileSync(edited, "edited");
  const moved = await open(file());
  const dir = dirname(moved);
  renameSync(dir, dir + "-elsewhere");
  symlinkSync(dir + "-elsewhere", dir);
  await downloads.sweep(new AbortController().signal, later);
  assert.equal(readFileSync(edited, "utf8"), "edited");
  assert.ok(existsSync(moved));
});

test("at rest the newest unmodified copies fit in 256 MiB, discarding oversized videos first", async t => {
  const { config, downloads, file } = fixture(t);
  const add = (mb: number) => {
    const ref = { ...file(), size: mb * 1024 ** 2 };
    return downloads.open(ref, async () => {
      const dir = join(config.project.dir, "attachments", ref.key.split("/").at(-2)!);
      mkdirSync(dir, { recursive: true });
      const path = join(dir, ref.name);
      writeFileSync(path, "");
      truncateSync(path, ref.size);
      return path;
    });
  };
  const first = await add(50);
  const latest = await add(256);
  const video = await add(1024);
  await downloads.sweep(new AbortController().signal);
  assert.ok(existsSync(latest));
  assert.ok(!existsSync(first));
  assert.ok(!existsSync(video));
});
