// A bot's files on their way to the owner: large ones in parts, how far one got, and the copy that opens while the
// machine sleeps.
import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HAS_ATTACHMENTS } from "../src/attachments";
import { BotFiles, LARGE_FILES_KEPT_BYTES } from "../src/botFiles";
import { type Desk, desk } from "../src/desk";
import { UPLOAD_PART_BYTES } from "../src/wire";
import { Box, call, device, fakeWorld, now, reset, rows, settle, wakes } from "./harness";

const MB = 1024 * 1024;
const SIZE = 26 * MB;
const ID = "0b7d2c1e-6a49-4c8e-9a51-3f0e8d6b2a10";
const PAGE = { session: "cs_phone" };
const CAPS = ["files", "rest", "warm"];

const file = new Uint8Array(SIZE).map((_, i) => (i * 31) >> 8);
const part = (n: number) => file.subarray((n - 1) * UPLOAD_PART_BYTES, n * UPLOAD_PART_BYTES);

const pool = () => env.GATEWAY as unknown as { usePool(answers: unknown): Promise<void> };

let box: Box;

beforeEach(async () => {
  await reset();
  fakeWorld();
  box = await Box.connect("bot-brew", { caps: CAPS });
});

afterEach(() => {
  vi.restoreAllMocks();
});

const about = (more: Record<string, string>, name = "video.mp4") => `/v1/box/artifacts?${new URLSearchParams({ id: ID, name, size: String(SIZE), ...more })}`;
const send = (method: string, query: Record<string, string>, body?: BodyInit, token = "bot-brew") =>
  call(about(query), { method, body, origin: null, headers: { authorization: `Bearer ${token}`, ...(body instanceof Uint8Array ? { "content-length": String(body.length) } : {}) } });
const asks = () => box.received.flatMap((f) => (f.t === "file" ? [f] : []));
const look = (path: string, more = "") => call(`/v1/client/bots/brew-site/file?path=${encodeURIComponent(path)}&ref${more}`, PAGE);

async function begin(wanted: Record<string, string>): Promise<Record<string, string>> {
  const { upload } = await (await send("POST", wanted)).json<{ upload: string }>();
  return { ...wanted, upload };
}

async function deliver(wanted: Record<string, string>): Promise<Response> {
  const query = await begin(wanted);
  const parts: string[] = [];
  for (const n of [1, 2]) parts.push((await (await send("PUT", { ...query, part: String(n), sent: String((n - 1) * UPLOAD_PART_BYTES) }, part(n))).json<{ etag: string }>()).etag);
  return send("POST", query, JSON.stringify({ parts }));
}

describe("a file too large for one upload", () => {
  const TURN = { turn: "c:m1" };

  it("comes in parts, joins the reply, and is read piece by piece", async () => {
    const phone = await device();
    expect((await send("POST", TURN)).status).toBe(409);
    await phone.send({ t: "send", bot: "brew-site", clientId: "m1", text: "Cut the video." });
    await box.durable({ t: "accepted", turn: "c:m1" });
    const done = await deliver(TURN);
    expect(done.status).toBe(200);
    const ref = await done.json<{ key: string }>();
    expect(ref).toMatchObject({ name: "video.mp4", mime: "video/mp4", size: SIZE });
    expect(await (await send("POST", TURN)).json()).toEqual(ref);

    await box.durable({ t: "finished", turn: "c:m1", outcome: { kind: "done" }, reply: "Here it is.", usage: null, at: now() });
    await settle();
    expect(phone.events().findLast((e) => e.kind === "message")!.message.attachments).toEqual([ref]);
    const url = `/v1/client/attachments/${encodeURIComponent(ref.key)}`;
    for (const where of [url, `${url}?preview`]) {
      const some = await call(where, { ...PAGE, headers: { range: `bytes=${UPLOAD_PART_BYTES - 2}-${UPLOAD_PART_BYTES + 1}` } });
      expect([some.status, some.headers.get("content-range")]).toEqual([206, `bytes ${UPLOAD_PART_BYTES - 2}-${UPLOAD_PART_BYTES + 1}/${SIZE}`]);
      expect(new Uint8Array(await some.arrayBuffer())).toEqual(file.slice(UPLOAD_PART_BYTES - 2, UPLOAD_PART_BYTES + 2));
    }
    expect(await rows("SELECT size FROM large_files")).toEqual([{ size: SIZE }]);
  });

  it("takes no part of the wrong size, no end with parts missing, and nothing from another bot", async () => {
    const phone = await device();
    await phone.send({ t: "send", bot: "brew-site", clientId: "m1", text: "Cut the video." });
    await box.durable({ t: "accepted", turn: "c:m1" });
    const query = await begin(TURN);
    expect((await send("PUT", { ...query, part: "1" }, part(2))).status).toBe(400);
    expect((await send("PUT", { ...query, part: "3" }, part(2))).status).toBe(400);
    expect((await send("PUT", { ...query, part: "1" }, part(1), "bot-seo")).status).toBeGreaterThanOrEqual(400);
    expect((await send("POST", query, JSON.stringify({ parts: ["one"] }))).status).toBe(400);
    expect((await send("POST", { ...TURN, size: String(1024 * MB + 1) })).status).toBe(413);
    expect((await send("DELETE", query)).status).toBe(204);
    expect((await env.FILES!.list()).objects).toEqual([]);
  });

  it("tells the owner who opened it how far it got, for as long as it moves", async () => {
    const first = look("out/video.mp4");
    await vi.waitFor(() => expect(asks()).toHaveLength(1));
    const query = await begin({ ask: asks()[0]!.id });
    const { etag: one } = await (await send("PUT", { ...query, part: "1", sent: "0" }, part(1))).json<{ etag: string }>();
    const moving = await first;
    expect([moving.status, await moving.json()]).toEqual([202, { sending: { sent: 0, size: SIZE } }]);
    const second = look("out/video.mp4", "&again");
    const { etag: two } = await (await send("PUT", { ...query, part: "2", sent: String(UPLOAD_PART_BYTES) }, part(2))).json<{ etag: string }>();
    expect(await (await second).json()).toEqual({ sending: { sent: UPLOAD_PART_BYTES, size: SIZE } });
    const ref = await (await send("POST", query, JSON.stringify({ parts: [one, two] }))).json();
    expect(await (await look("out/video.mp4", "&again")).json()).toEqual(ref);
    expect(asks()).toHaveLength(1);
    void look("out/video.mp4");
    await vi.waitFor(() => expect(asks()).toHaveLength(2));
    await box.send({ t: "file", id: asks()[1]!.id, error: "Gone." });
  });

  it("makes room by letting the oldest go, and keeps none past its time", async () => {
    const DAY = 24 * 60 * 60_000;
    const large = 1024 * MB;
    await runInDurableObject(desk(env), async (_, { storage }) => {
      const files = new BotFiles(storage.sql, env.FILES);
      const ref = (key: string) => ({ key, name: "a.mp4", mime: "video/mp4", size: large });
      for (const key of ["expired", "old", "newer"]) await env.FILES!.put(key, "x");
      await files.keep(ref("expired"), 0);
      for (let i = 0; i < LARGE_FILES_KEPT_BYTES / large; i++) await files.keep(ref(i === 0 ? "old" : i === 1 ? "newer" : `more-${i}`), 31 * DAY + i);
      expect((await env.FILES!.list()).objects.map((o) => o.key)).toEqual(["newer", "old"]);
      await files.keep(ref("last"), 32 * DAY);
      expect((await env.FILES!.list()).objects.map((o) => o.key)).toEqual(["newer"]);
      await files.keep({ ...ref("small"), size: MB }, 32 * DAY);
      expect(storage.sql.exec("SELECT SUM(size) AS n FROM large_files").one().n).toBe(LARGE_FILES_KEPT_BYTES);
    });
  });
});

it("counts what the files in the chats take, each once and only while it can still be opened", async () => {
  const DAY = 24 * 60 * 60_000;
  await runInDurableObject(desk(env), async (_, { storage: { sql } }) => {
    const files = new BotFiles(sql, env.FILES);
    const say = (at: number, ...sent: [string, number][]) => sql.exec("INSERT INTO chat_messages (bot, role, text, attachments, at) VALUES ('brew-site', 'bot', '', ?, ?)",
      JSON.stringify(sent.map(([key, size]) => ({ key, name: "a.mp4", mime: "video/mp4", size }))), at);
    const upload = (key: string, state: string) => sql.exec("INSERT INTO owner_uploads (id, key, mime, size, state, at, due) VALUES (?, ?, 'video/mp4', ?, ?, 0, 0)", key, key, 30 * MB, state);
    expect(files.storedBytes(40 * DAY)).toBe(0);

    say(9 * DAY, ["small-old", MB]);
    say(20 * DAY, ["small", 2 * MB], ["small-too", 3 * MB]);
    say(39 * DAY, ["small", 2 * MB], ["small-old", MB]);
    expect(files.storedBytes(40 * DAY)).toBe(5 * MB);

    say(39 * DAY, ["made", 40 * MB], ["made-gone", 40 * MB], ["sent", 30 * MB], ["sent-gone", 30 * MB], ["never-kept", 50 * MB]);
    await files.keep({ key: "made", name: "a.mp4", mime: "video/mp4", size: 40 * MB }, 39 * DAY);
    await files.keep({ key: "in-no-chat", name: "a.mp4", mime: "video/mp4", size: 60 * MB }, 39 * DAY);
    upload("sent", "stored");
    upload("sent-gone", "quota_only");
    expect(files.storedBytes(40 * DAY)).toBe(5 * MB + 40 * MB + 30 * MB);

    const plan = sql.exec<{ detail: string }>("EXPLAIN QUERY PLAN SELECT 1 FROM chat_messages m, json_each(m.attachments) file WHERE " + HAS_ATTACHMENTS).toArray();
    expect(plan.map((step) => step.detail)).toContainEqual(expect.stringContaining("chat_files"));
  });
});

describe("a file whose machine sleeps", () => {
  const put = (ask: string, name: string) => send("PUT", { ask, name }, new TextEncoder().encode(name));

  async function open(path: string): Promise<{ key: string }> {
    const before = asks().length;
    const opened = look(path);
    await vi.waitFor(() => expect(asks()).toHaveLength(before + 1));
    await put(asks().at(-1)!.id, path);
    return (await opened).json();
  }

  async function sleep(files?: string[]): Promise<void> {
    await box.send({ t: "busy", why: [] });
    await rows("UPDATE projects SET generation = 1");
    const rests = () => box.received.filter((f) => f.t === "rest").length;
    const before = rests();
    const answer = runInDurableObject(desk(env), (instance: Desk) => instance.confirmIdle("brew-site", 1));
    await vi.waitFor(() => expect(rests()).toBe(before + 1));
    await box.send({ t: "rested", ...(files ? { files } : {}) });
    expect(await answer).toBe("fenced");
    await settle();
  }

  beforeEach(() => pool().usePool({ wake: { kind: "waking", generation: 1 } }));

  it("opens from its copy without a wake while nothing can have changed it, on every device", async () => {
    const [kept, changed] = [await open("kept.md"), await open("changed.md")];
    await sleep(["kept.md"]);
    expect(await (await look("kept.md")).json()).toEqual(kept);
    const page = await call("/v1/client/bots/brew-site/file?path=kept.md", { ...PAGE, redirect: "manual" });
    expect(page.headers.get("location")).toBe(`/v1/client/attachments/${encodeURIComponent(kept.key)}`);
    expect(await wakes()).toEqual([]);

    const waits = look("changed.md");
    await vi.waitFor(async () => expect(await wakes()).toHaveLength(1));
    box = await Box.connect("bot-brew", { caps: CAPS });
    await put(asks()[0]!.id, "changed.md");
    expect(await (await waits).json()).toEqual(changed);
    const again = look("kept.md");
    await vi.waitFor(() => expect(asks().map((f) => f.path)).toEqual(["changed.md", "kept.md"]));
    await put(asks()[1]!.id, "kept.md");
    expect(await (await again).json()).toEqual(kept);
  });

  it("is asked for when its copy is gone, or its box did not say that it is unchanged", async () => {
    const { key } = await open("a.md");
    await sleep();
    void look("a.md");
    await vi.waitFor(async () => expect(await wakes()).toHaveLength(1));
    box = await Box.connect("bot-brew", { caps: CAPS });
    await vi.waitFor(() => expect(asks()).toHaveLength(1));
    await put(asks()[0]!.id, "a.md");
    await sleep(["a.md"]);
    await env.FILES!.delete(key);
    void look("a.md");
    await vi.waitFor(async () => expect(await wakes()).toHaveLength(2));
    box = await Box.connect("bot-brew", { caps: CAPS });
    await vi.waitFor(() => expect(asks()).toHaveLength(1));
    await box.send({ t: "file", id: asks()[0]!.id, error: "Gone." });
  });
});
