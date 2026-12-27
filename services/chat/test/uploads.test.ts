import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { desk } from "../src/desk";
import { FileBudget } from "../src/fileBudget";
import { type AttachmentRef, FILE_MAX_BYTES, UPLOAD_PART_BYTES } from "../src/wire";
import { Box, bucky, call, device, fakeWorld, gateway, now, reset, rows, setNow, tick } from "./harness";

const MB = 1024 ** 2;
const DAY = 24 * 60 * 60_000;
const size = 25 * MB + 1;
const name = "movie.mp4";
const session = "cs_phone";
const path = (id: string) => `/v1/client/uploads?id=${id}`;
const start = (id: string, bytes = size, bot = "brew-site") => call(`${path(id)}&bot=${bot}&name=${name}&size=${bytes}`, {
  session, method: "POST", headers: { "content-type": "video/mp4" },
});
const part = (id: string, n: number, bytes: number) => call(`${path(id)}&part=${n}`, {
  session, method: "PUT", body: new Uint8Array(bytes).fill(n), headers: { "content-length": String(bytes) },
});
const finish = (id: string, parts: string[]) => {
  const body = JSON.stringify({ parts });
  return call(path(id), { session, method: "POST", body, headers: { "content-length": String(body.length) } });
};
const cancel = (id: string) => call(path(id), { session, method: "DELETE" });

let box: Box;
beforeEach(async () => {
  await reset();
  fakeWorld();
  box = await Box.connect();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function sendParts(id: string) {
  const parts: string[] = [];
  for (const [index, bytes] of [UPLOAD_PART_BYTES, size - UPLOAD_PART_BYTES].entries()) {
    const response = await part(id, index + 1, bytes);
    expect(response.status).toBe(200);
    parts.push((await response.json<{ etag: string }>()).etag);
  }
  return parts;
}

it("joins a large owner's file once, previews ranges and opens it on demand in the right position in a mixed turn", async () => {
  const id = crypto.randomUUID();
  expect((await start(id)).status).toBe(200);
  const parts = await sendParts(id);
  const retried = await part(id, 2, size - UPLOAD_PART_BYTES);
  parts[1] = (await retried.json<{ etag: string }>()).etag;
  expect((await start(id)).status).toBe(200);
  expect((await finish(id, parts.slice(1))).status).toBe(400);
  const [completed, concurrent] = await Promise.all([finish(id, parts), finish(id, parts)]);
  expect(completed.status).toBe(200);
  const ref = await completed.json<AttachmentRef>();
  expect(ref).toMatchObject({ name, size, mime: "video/mp4" });
  expect(await concurrent.json()).toEqual(ref);
  expect(await (await finish(id, parts)).json()).toEqual(ref);
  expect(await (await start(id)).json()).toEqual(ref);
  expect(await rows("SELECT size, state FROM owner_uploads")).toEqual([{ size, state: "draft" }]);

  const url = `/v1/client/attachments/${encodeURIComponent(ref.key)}?preview`;
  const preview = await call(url, { session, headers: { range: `bytes=${UPLOAD_PART_BYTES - 1}-${UPLOAD_PART_BYTES}` } });
  expect(preview.status).toBe(206);
  expect(new Uint8Array(await preview.arrayBuffer())).toEqual(new Uint8Array([1, 2]));

  const phone = await device();
  const small = { name: "pic.jpg", key: `att/brew-site/${crypto.randomUUID()}/pic.jpg`, size: 6, mime: "image/jpeg" };
  for (const wrong of [{ ...ref, size: 2 }, { ...ref, mime: "image/jpeg" }, { ...ref, key: small.key }]) {
    await phone.send({ t: "send", bot: "brew-site", text: "", clientId: crypto.randomUUID(), attachments: [wrong] });
    expect(phone.frames.at(-1)).toMatchObject({ t: "refused" });
  }
  expect(await rows("SELECT state FROM owner_uploads")).toEqual([{ state: "draft" }]);
  await phone.send({ t: "send", bot: "brew-site", clientId: "movie", text: "", attachments: [small, ref] });
  await cancel(id);
  expect(await rows("SELECT state FROM owner_uploads")).toEqual([{ state: "stored" }]);
  expect(await (await finish(id, parts)).json()).toEqual(ref);
  expect((await env.FILES!.head(ref.key))?.size).toBe(size);
  const turn = box.turns()[0]!;
  expect(turn.attachments).toEqual([small]);
  const file = /"file":"(\d+\.2)"/.exec(turn.text)?.[1];
  expect(file).toBeTruthy();
  expect(turn.text).not.toContain(ref.key);
  await phone.send({ t: "send", bot: "brew-site", clientId: "next", text: "later", attachments: [small] });
  const [next] = await rows("SELECT id FROM chat_messages WHERE client_id = 'next'");
  expect((await bucky(turn.turn, "read_conversation", { file: `${next!.id}.1` })).ok).toBe(false);
  expect((await bucky(turn.turn, "read_conversation", { file })).attachment).toEqual(ref);
  await box.durable({ t: "accepted", turn: turn.turn });
  expect((await bucky(turn.turn, "read_conversation", { file })).attachment).toEqual(ref);
  expect((await call(`/v1/box/attachments/${encodeURIComponent(ref.key)}`, { origin: null, headers: { authorization: "Bearer bot-seo" } })).status).toBe(403);
});

it("requires a signed-in owner, same origin, valid bot and exact part lengths", async () => {
  const id = crypto.randomUUID();
  const url = `${path(id)}&bot=brew-site&name=a&size=${size}`;
  expect((await call(url, { method: "POST" })).status).toBe(401);
  expect((await call(url, { session, method: "POST", origin: "https://another.example" })).status).toBe(403);
  expect((await start(id, size, "missing")).status).toBe(404);
  expect((await start(id, FILE_MAX_BYTES + 1)).status).toBe(413);
  expect((await start(id, 25 * MB)).status).toBe(413);
  expect((await start(id, FILE_MAX_BYTES)).status).toBe(200);
  expect((await start(id, size)).status).toBe(409);
  for (const n of [0, 1, 65]) expect((await part(id, n, 10)).status).toBe(400);
  expect((await cancel(id)).status).toBe(200);
  expect((await part(id, 1, 10)).status).toBe(410);
  expect(await rows("SELECT id FROM owner_uploads")).toEqual([]);
});

it("keeps reservations local to the account, even if another owner knows the upload ID", async () => {
  const id = crypto.randomUUID();
  const other = `cs2.abbbbbbbbbbbbbbb.${"p".repeat(43)}`;
  await gateway().addSession(other, "Other phone");
  await start(id);
  expect((await call(path(id) + "&part=1", { method: "PUT", session: other, body: "x" })).status).toBe(410);
  expect((await call(path(id), { method: "POST", session: other, body: "{}" })).status).toBe(410);
  await call(path(id), { method: "DELETE", session: other });
  expect(await rows("SELECT state FROM owner_uploads")).toEqual([{ state: "pending" }]);
  await cancel(id);
});

it("reserves across devices, releases cancellations and interrupted uploads, and leaves ordinary files alone", async () => {
  const ids = Array.from({ length: 11 }, () => crypto.randomUUID());
  const responses = await Promise.all(ids.map(id => start(id, FILE_MAX_BYTES)));
  const blocked = responses.findIndex(r => r.status === 429);
  expect(responses.filter(r => r.ok)).toHaveLength(10);
  expect(await responses[blocked]!.json()).toMatchObject({ error: expect.stringContaining("10 GB") });
  expect((await call("/v1/client/uploads?bot=brew-site&name=x", { session, method: "PUT", body: "hello" })).status).toBe(200);
  const other = ids.find((_, i) => i !== blocked)!;
  await cancel(other);
  expect((await start(ids[blocked]!, FILE_MAX_BYTES)).status).toBe(200);
  await tick(3 * 60 * 60_000);
  expect(await rows("SELECT id FROM owner_uploads")).toEqual([]);
});

it("cleans up removed and abandoned drafts without refunding completed transfers or allowing stale sends", async () => {
  const ids = [crypto.randomUUID(), crypto.randomUUID()];
  const refs: AttachmentRef[] = [];
  for (const id of ids) {
    await start(id);
    refs.push(await (await finish(id, await sendParts(id))).json<AttachmentRef>());
  }
  const [removed, abandoned] = refs;
  await cancel(ids[0]!);
  await cancel(ids[0]!);
  expect(await env.FILES!.head(removed!.key)).toBeNull();
  expect((await start(ids[0]!)).status).toBe(410);
  const phone = await device();
  await phone.send({ t: "send", bot: "brew-site", text: "", clientId: "removed", attachments: [removed] });
  expect(phone.frames.at(-1)).toMatchObject({ t: "refused" });
  await tick(DAY - 1);
  expect((await env.FILES!.head(abandoned!.key))?.size).toBe(size);
  await tick(1);
  expect(await env.FILES!.head(abandoned!.key)).toBeNull();
  expect(await rows("SELECT state, SUM(size) AS used FROM owner_uploads GROUP BY state")).toEqual([{ state: "quota_only", used: 2 * size }]);
  await tick(6 * DAY);
  expect(await rows("SELECT id FROM owner_uploads")).toEqual([]);
});

it("only evicts past 2 GB on send, counts even removed files for seven rolling days, then frees the allowance", async () => {
  const old = `att/brew-site/${crypto.randomUUID()}/old.mov`;
  await env.FILES!.put(old, "old");
  await runInDurableObject(desk(env), (_, state) => {
    for (let i = 0; i < 10; i++) {
      state.storage.sql.exec("INSERT INTO owner_uploads (id,key,mime,size,state,at,due) VALUES (?,?,'video/mp4',?,?,?,?)",
        crypto.randomUUID(), i === 0 ? old : "test-" + i, i === 9 ? FILE_MAX_BYTES - size : FILE_MAX_BYTES,
        i < 2 ? "stored" : "quota_only", now() - DAY + i, now() + 6 * DAY + i);
    }
  });
  const id = crypto.randomUUID();
  expect((await start(id)).status).toBe(200);
  const ref = await (await finish(id, await sendParts(id))).json<AttachmentRef>();
  await tick(1);
  const phone = await device();
  await phone.send({ t: "send", bot: "brew-site", tab: "missing", text: "", clientId: "wrong", attachments: [ref] });
  expect(phone.frames.at(-1)).toMatchObject({ t: "refused" });
  expect((await env.FILES!.head(old))?.size).toBe(3);
  expect((await start(crypto.randomUUID())).status).toBe(429);
  await phone.send({ t: "send", bot: "brew-site", text: "", clientId: "sent", attachments: [ref] });
  expect(await env.FILES!.head(old)).toBeNull();
  expect(await rows("SELECT key FROM owner_uploads WHERE state = 'stored' ORDER BY at")).toEqual([{ key: "test-1" }, { key: ref.key }]);
  expect((await env.FILES!.head(ref.key))?.size).toBe(size);
  expect((await start(crypto.randomUUID())).status).toBe(429);
  await tick(6 * DAY - 2);
  expect((await start(crypto.randomUUID())).status).toBe(429);
  await tick(1);
  expect((await start(crypto.randomUUID())).status).toBe(200);
  await tick(DAY + 1);
  expect(await rows("SELECT id FROM owner_uploads")).toEqual([]);
  expect(await env.FILES!.head(ref.key)).toBeNull();
});

it("keeps files readable for active and queued turns until the next cleanup after each finishes", async () => {
  const phone = await device();
  const keys: string[] = [];
  for (let i = 0; i < 4; i++) {
    const id = crypto.randomUUID();
    const key = `att/brew-site/${id}/${name}`;
    keys.push(key);
    await env.FILES!.put(key, String(i));
    await rows("INSERT INTO owner_uploads (id,key,mime,size,state,at,due) VALUES (?,?,'video/mp4',?,'draft',?,?)",
      id, key, FILE_MAX_BYTES, now(), now() + DAY);
    const file = { key, name, size: FILE_MAX_BYTES, mime: "video/mp4" };
    await phone.send({ t: "send", bot: "brew-site", text: "", clientId: id, attachments: [file] });
    await tick(1);
  }
  expect(box.turns()).toHaveLength(1);
  expect(await rows("SELECT COUNT(*) AS n FROM owner_uploads WHERE state = 'removing'")).toEqual([{ n: 2 }]);
  expect((await env.FILES!.head(keys[0]!))?.size).toBe(1);
  expect((await env.FILES!.head(keys[1]!))?.size).toBe(1);
  for (let i = 0; i < 2; i++) {
    const { turn } = box.turns()[i]!;
    await box.durable({ t: "accepted", turn });
    await box.durable({ t: "finished", turn, outcome: { kind: "done" }, reply: "ok", at: now(), usage: null });
    await tick(60 * 60_000);
    expect(await env.FILES!.head(keys[i]!)).toBeNull();
    expect((await env.FILES!.head(keys[i + 1]!))?.size).toBe(1);
    expect(phone.events()).toContainEqual(expect.objectContaining({ kind: "files-expired", keys: [keys[i]] }));
  }
  const page = await call("/v1/client/bots/brew-site/messages", { session });
  const { messages } = await page.json<{ messages: { role: string; attachments: { expired?: boolean }[] }[] }>();
  for (const list of [messages, (await device()).frames[0]!.messages as typeof messages]) {
    expect(list.filter(m => m.role === "owner").map(m => m.attachments[0]?.expired)).toEqual([true, true, undefined, undefined]);
  }
});

async function uploadMovie() {
  const id = crypto.randomUUID();
  expect((await start(id)).status).toBe(200);
  return (await finish(id, await sendParts(id))).json<AttachmentRef>();
}

it("starts the file timer only on demand and stops only that turn even on repeated reads", async () => {
  const ref = await uploadMovie();
  const phone = await device();
  await phone.send({ t: "send", bot: "brew-site", clientId: "work", text: "", attachments: [ref] });
  const { turn, text, session } = box.turns()[0]!;
  await box.durable({ t: "accepted", turn });
  await box.durable({ t: "started", turn, at: now() });
  const file = /"file":"([\d.]+)"/.exec(text)![1];
  const running = async (ms: number) => {
    setNow(now() + ms);
    await box.send({ t: "busy", why: ["session"] });
    await tick(0);
  };
  await running(11 * 60_000);
  expect(box.received.some(f => f.t === "stop")).toBe(false);
  const first = await bucky(turn, "read_conversation", { file });
  expect(first.attachment).toEqual(ref);
  expect(first.fileGrant?.deadline).toBe(now() + 10 * 60_000);
  await running(10 * 60_000 - 1);
  expect(await bucky(turn, "read_conversation", { file })).toEqual(first);
  expect(box.received.some(f => f.t === "stop")).toBe(false);
  await running(1);
  expect(box.received.filter(f => f.t === "stop")).toEqual([{ t: "stop", session: session.id, turn }]);
  expect((await bucky(turn, "read_conversation", { file })).ok).toBe(false);
  await box.durable({ t: "finished", turn, at: now(), outcome: { kind: "stopped" }, reply: "", usage: null });
  expect(phone.frames.findLast(f => f.kind === "message")!.message.outcome).toMatchObject({ kind: "error", message: expect.stringContaining("large file") });
});

it("does not allow an owner upload to reach the box outside a budgeted read", async () => {
  const ref = await uploadMovie();
  const download = (token?: string) => call("/v1/box/attachments/" + encodeURIComponent(ref.key), {
    origin: null, headers: { authorization: "Bearer bot-brew", ...(token && { "x-bucky-file-grant": token }) },
  });
  const unapproved = await download();
  await unapproved.body?.cancel();
  expect(unapproved.status).toBe(403);
  const phone = await device();
  await phone.send({ t: "send", bot: "brew-site", clientId: "large", text: "", attachments: [ref] });
  const { turn, text } = box.turns()[0]!;
  await box.durable({ t: "accepted", turn });
  const file = /"file":"([\d.]+)"/.exec(text)![1];
  const grant = (await bucky(turn, "read_conversation", { file })).fileGrant!;
  expect((await download("wrong")).status).toBe(403);
  const ok = await download(grant.token);
  expect(ok.status).toBe(200);
  expect((await ok.arrayBuffer()).byteLength).toBe(size);
  await tick(90_000);
  await box.durable({ t: "finished", turn, outcome: { kind: "done" }, reply: "ok", at: now(), usage: null });
  expect((await download(grant.token)).status).toBe(403);
  expect(await rows("SELECT deadline - started AS ms FROM file_time")).toEqual([{ ms: 90_000 }]);
  await phone.send({ t: "send", bot: "brew-site", clientId: "history", text: "open it again" });
  const later = box.turns()[1]!;
  await box.durable({ t: "accepted", turn: later.turn });
  const again = (await bucky(later.turn, "read_conversation", { file })).fileGrant!;
  expect(again.token).not.toBe(grant.token);
  expect(again.deadline).toBe(now() + 10 * 60_000);
  expect((await download(grant.token)).status).toBe(403);
  await phone.send({ t: "stop", bot: "brew-site", tab: null });
  const stopped = await download(again.token);
  await stopped.body?.cancel();
  expect(stopped.status).toBe(403);
});

it("shares reservations across concurrent bots, refunds unused time and replenishes only the time outside the rolling window", async () => {
  await runInDurableObject(desk(env), (_, state) => {
    const budget = new FileBudget(state.storage.sql);
    const start = now();
    const minute = 60_000;
    for (let i = 0; i < 4; i++) {
      expect(budget.reserve("t" + i, "bot" + i, "movie", start)).toMatchObject({ deadline: start + 10 * minute });
    }
    expect(budget.reserve("t4", "new", "movie", start)).toMatch(/40 minutes/);
    expect(budget.finish("t0", start + 7 * minute)).toBe(false);
    const resumed = new FileBudget(state.storage.sql);
    const partial = resumed.reserve("t4", "new", "movie", start + 7 * minute);
    if (typeof partial === "string") throw new Error(partial);
    expect(partial.deadline).toBe(start + 10 * minute);
    state.storage.sql.exec("INSERT INTO turns (id, session, project, text, state, queued_at, steps) VALUES ('t4', 's', 'new', '', 'started', ?, '[]')", start);
    expect(resumed.permits(partial.token, "new", "other", start + 7 * minute)).toBe(false);
    expect(resumed.permits(partial.token, "bot1", "movie", start + 7 * minute)).toBe(false);
    expect(resumed.reserve("t4", "new", "other", start + 8 * minute)).toEqual(partial);
    expect(resumed.permits(partial.token, "new", "other", start + 8 * minute)).toBe(true);
    expect(resumed.permits(partial.token, "new", "movie", partial.deadline)).toBe(false);
    expect(resumed.expired(partial.deadline).sort()).toEqual(["t1", "t2", "t3", "t4"]);
    expect(resumed.nextDue()).toBeNull();
    const cutoff = start + 30 * DAY;
    expect(resumed.reserve("t5", "new", "movie", cutoff)).toMatch(/40 minutes/);
    expect(resumed.reserve("t5", "new", "movie", cutoff + minute)).toMatchObject({ deadline: cutoff + 5 * minute });
  });
});

it("still opens small files after the large file time is exhausted", async () => {
  const ref = await uploadMovie();
  const small = { key: `att/brew-site/${crypto.randomUUID()}/ok.txt`, name: "ok.txt", size: 2, mime: "text/plain" };
  await env.FILES!.put(small.key, "ok", { httpMetadata: { contentType: small.mime } });
  await rows("INSERT INTO file_time VALUES ('other', 'old-bot', ?, ?, 'expired', '[]', 1)", now() - 40 * 60_000, now());
  const phone = await device();
  await phone.send({ t: "send", bot: "brew-site", clientId: "new", text: "", attachments: [ref, small] });
  const { turn, text, attachments } = box.turns()[0]!;
  expect(attachments).toEqual([small]);
  await box.durable({ t: "accepted", turn });
  const file = /"file":"(\d+)\.1"/.exec(text)![1];
  expect(await bucky(turn, "read_conversation", { file: file + ".1" })).toMatchObject({ ok: false, text: expect.stringContaining("40 minutes") });
  expect(await bucky(turn, "read_conversation", { file: file + ".2" })).toEqual({ ok: true, text: "", attachment: small });
  const response = await call("/v1/box/attachments/" + encodeURIComponent(small.key), {
    origin: null, headers: { authorization: "Bearer bot-brew" },
  });
  expect(await response.text()).toBe("ok");
});

it("limits attempts to write a part, even for a cancelled upload", async () => {
  const id = crypto.randomUUID();
  await start(id);
  expect((await part(id, 2, 2)).status).toBe(400);
  for (let n = 0; n < 3; n++) expect((await part(id, 2, size - UPLOAD_PART_BYTES)).status).toBe(200);
  expect((await part(id, 2, size - UPLOAD_PART_BYTES)).status).toBe(429);
  await cancel(id);
  expect(await rows("SELECT SUM(writes) AS writes FROM upload_requests")).toEqual([{ writes: 4 }]);
  await rows("UPDATE upload_requests SET writes = 4096");
  expect((await start(crypto.randomUUID())).status).toBe(429);
  await tick(7 * DAY + 60 * 60_000);
  expect((await start(crypto.randomUUID())).status).toBe(200);
});
