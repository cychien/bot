import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { appendFile, mkdir, mkdtemp, rm, truncate, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { attachFile, OpenedFiles } from "../src/artifacts.ts";

const MB = 1024 * 1024;
const LARGE = 40 * MB + 7;
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** The chat Worker's part of a delivery. `before` may answer a request in its place. */
function desk(before: (method: string, query: URLSearchParams) => Response | Promise<Response | null> | null = () => null) {
  const asked: string[] = [];
  const parts = new Map<number, Buffer>();
  const sent: number[] = [];
  let whole: Buffer | null = null;
  const fetcher: typeof fetch = async (input, init) => {
    const query = new URL(String(input)).searchParams;
    const part = query.get("part");
    asked.push(part ? `PUT ${part}` : init!.method!);
    const answer = await before(init!.method!, query);
    if (answer) return answer;
    if (init!.method === "DELETE") return new Response(null, { status: 204 });
    if (part) {
      parts.set(Number(part), Buffer.from(init!.body as Uint8Array));
      sent.push(Number(query.get("sent")));
      return Response.json({ etag: `etag-${part}` });
    }
    if (init!.method === "POST" && !query.has("upload")) return Response.json({ upload: "upload-1" });
    if (init!.method === "PUT") whole = Buffer.from(init!.body as Uint8Array);
    else {
      const { parts: etags } = JSON.parse(String(init!.body)) as { parts: string[] };
      assert.deepEqual(etags, etags.map((_, i) => `etag-${i + 1}`));
      whole = Buffer.concat(etags.map((_, i) => parts.get(i + 1)!));
    }
    return Response.json({ key: "k", name: query.get("name"), size: whole!.length });
  };
  return { fetcher, asked, parts, sent, whole: () => whole };
}

describe("a file for the owner", () => {
  let folder: string;
  let dir: string;
  let config: ConstructorParameters<typeof OpenedFiles>[0];
  const video = randomBytes(LARGE);

  before(async () => {
    folder = await mkdtemp(join(tmpdir(), "box-output-"));
    dir = join(folder, "work");
    config = { desk: new URL("wss://desk.example/v1/box/connect"), botToken: "bot-token", project: { name: "sample", dir } };
    await mkdir(dir);
    await writeFile(join(dir, "video.mp4"), video);
  });
  after(() => rm(folder, { recursive: true, force: true }));

  test("goes in parts when it is large, each sent again if it was lost", async () => {
    let lost = 0;
    const to = desk((method, query) => {
      if (query.get("part") !== "2" || lost === 2) return null;
      lost++;
      if (lost === 1) throw new TypeError("fetch failed");
      return Response.json({ error: "busy" }, { status: 503 });
    });
    const answer = await attachFile(config, "turn-1", "video.mp4", to.fetcher);
    assert.deepEqual(answer, { ok: true, text: 'Attached "video.mp4" to this reply. The owner can open it in chat if supported or download the original.' });
    assert.equal(sha(to.whole()!), sha(video));
    assert.deepEqual([...to.parts].sort(([a], [b]) => a - b).map(([, bytes]) => bytes.length), [16 * MB, 16 * MB, 8 * MB + 7]);
    assert.deepEqual(to.asked.filter((a) => a === "PUT 2"), ["PUT 2", "PUT 2", "PUT 2"]);
    assert.ok(to.sent.every((bytes) => bytes < LARGE));
    assert.equal(to.asked.at(-1), "POST");
  });

  test("is not sent again when it is there already", async () => {
    const to = desk((method, query) => Response.json({ key: "k", name: query.get("name"), size: Number(query.get("size")) }));
    assert.equal((await attachFile(config, "turn-1", "video.mp4", to.fetcher)).ok, true);
    assert.deepEqual(to.asked, ["POST"]);
  });

  test("is given up when the owner no longer waits, or the bot still writes it", async () => {
    const stopped = desk((method, query) => (query.has("part") ? Response.json({ error: "This turn is no longer active." }, { status: 409 }) : null));
    assert.deepEqual(await attachFile(config, "turn-1", "video.mp4", stopped.fetcher), { ok: false, text: "This turn is no longer active." });
    assert.equal(stopped.asked.at(-1), "DELETE");
    assert.equal(stopped.whole(), null);

    await writeFile(join(dir, "render.mp4"), video);
    const written = desk(async (method, query) => {
      if (query.get("part") === "1") await appendFile(join(dir, "render.mp4"), "more");
      return null;
    });
    assert.match((await attachFile(config, "turn-1", "render.mp4", written.fetcher)).text, /changed while it was being read/);
    assert.equal(written.asked.at(-1), "DELETE");
  });

  test("has a largest size", async () => {
    await writeFile(join(dir, "disk.img"), "");
    await truncate(join(dir, "disk.img"), 1024 * MB + 1);
    const to = desk();
    assert.deepEqual(await attachFile(config, "turn-1", "disk.img", to.fetcher), { ok: false, text: "The file is over 1 GB. Compress it or split it." });
    assert.deepEqual(to.asked, []);
  });

  test("is sent once for one look, though the link came back meanwhile", async () => {
    const to = desk();
    const files = new OpenedFiles(config, to.fetcher);
    const look = { id: "ask-1", path: "video.mp4" };
    assert.deepEqual(await Promise.all([files.send(look), files.send(look)]), [null, null]);
    assert.equal(to.asked.length, 5);
  });

  test("counts as unchanged until anything happens to it", async () => {
    const files = new OpenedFiles(config, desk().fetcher);
    for (const name of ["a.md", "b.md", "c.md", "d.md"]) await writeFile(join(dir, name), "one");
    for (const path of ["a.md", "b.md:3", "c.md", "d.md", "gone.md"]) await files.send({ id: path, path });
    assert.deepEqual(await files.unchanged(), ["a.md", "b.md:3", "c.md", "d.md"]);
    await writeFile(join(dir, "a.md"), "two");
    await rm(join(dir, "c.md"));
    await utimes(join(dir, "d.md"), 0, 0);
    assert.deepEqual(await files.unchanged(), ["b.md:3"]);
    await files.send({ id: "again", path: "a.md" });
    assert.deepEqual(await files.unchanged(), ["b.md:3", "a.md"]);
  });
});
