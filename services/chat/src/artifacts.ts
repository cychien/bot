// A bot's file on its way to the owner. One that fits a single request comes whole. A larger one comes in parts of one
// size, each of which the box can send again: POST begins, PUT brings a part, POST with the parts ends, DELETE gives up.
// Every request names the file the same way, so nothing is kept here in between.
import type { Identity } from "../../gateway/src/identity";
import { attachmentKey, attachmentName } from "./attachments";
import type { Desk } from "./desk";
import type { Env } from "./env";
import { extension, mediaType } from "./fileTypes";
import { ATTACHMENT_MAX_BYTES, type AttachmentRef, OUTPUT_MAX_BYTES, OUTPUT_PART_BYTES } from "./wire";

interface BoxCaller {
  who: Identity;
  desk: DurableObjectStub<Desk>;
}

const MIME = new Map([
  ["png", "image/png"], ["jpg", "image/jpeg"], ["jpeg", "image/jpeg"], ["gif", "image/gif"], ["webp", "image/webp"],
]);

const count = (value: string | null) => (value !== null && /^\d{1,15}$/.test(value) ? Number(value) : NaN);
const no = (status: number, error: string) => Response.json({ error }, { status });

export async function boxArtifact(request: Request, env: Env, url: URL, { who, desk }: BoxCaller): Promise<Response> {
  const bot = await desk.botForBox(who);
  if (!bot) return new Response(null, { status: 403 });
  const { method, body } = request;
  const query = url.searchParams;
  const ask = query.get("ask");
  const turn = query.get("turn") ?? "";
  const wanted = ask ?? turn;
  const id = query.get("id") ?? "";
  const name = attachmentName(query.get("name") ?? "");
  if (!wanted || wanted.length > 250 || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(id) || !name) {
    return no(400, "The attachment needs a turn, file id and filename.");
  }
  const files = env.FILES;
  if (!files) return no(503, "Attachments are not set up.");
  const upload = query.get("upload");
  const whole = method === "PUT" && upload === null;
  const length = count(request.headers.get("content-length"));
  const size = whole ? length : count(query.get("size"));
  if (Number.isNaN(size)) return no(411, "The upload has no length.");
  if (whole && size > ATTACHMENT_MAX_BYTES) return no(413, "The file is over 25 MB.");
  if (size > OUTPUT_MAX_BYTES) return no(413, "The file is over 1 GB.");
  if (whole && !body && size > 0) return no(400, "The upload has no file body.");

  const mime = MIME.get(extension(name)) ?? mediaType(name) ?? (request.headers.get("content-type") === "text/plain" ? "text/plain" : "application/octet-stream");
  const ref: AttachmentRef = { key: attachmentKey(who.account, bot, name, id), name, mime, size };
  const sent = count(query.get("sent"));
  const admit = (stored: boolean) =>
    ask === null ? desk.boxArtifact(who, turn, ref, stored) : desk.boxFile(who, ask, ref, stored, Number.isNaN(sent) ? undefined : sent);
  const stored = { httpMetadata: { contentType: mime }, customMetadata: { turn } };
  const inUse = async () => {
    const held = await files.head(ref.key);
    return held && (held.customMetadata?.turn !== turn || held.size !== size) ? "The file id is already in use." : held;
  };
  const hand = async (fresh: boolean) => {
    const after = await admit(true);
    if (after === "attached") return Response.json(ref);
    if (fresh && ask === null) await files.delete(ref.key);
    return no(409, after);
  };

  if (method === "DELETE") {
    if (upload) await files.resumeMultipartUpload(ref.key, upload).abort().catch(() => {});
    return new Response(null, { status: 204 });
  }
  const before = await admit(false);
  if (before === "attached") return Response.json(ref);
  if (before !== "ready") return no(409, before);

  if (whole) {
    const put = await files.put(ref.key, body?.pipeThrough(new FixedLengthStream(size)) ?? new Uint8Array(), { onlyIf: { etagDoesNotMatch: "*" }, ...stored });
    if (!put) {
      const held = await inUse();
      if (typeof held === "string" || !held) return no(409, "The file id is already in use.");
    }
    return hand(!!put);
  }
  if (upload === null) {
    const held = await inUse();
    if (typeof held === "string") return no(409, held);
    if (held) return hand(false);
    return Response.json({ upload: (await files.createMultipartUpload(ref.key, stored)).uploadId });
  }
  const parts = Math.ceil(size / OUTPUT_PART_BYTES);
  const pending = files.resumeMultipartUpload(ref.key, upload);
  if (method === "PUT") {
    const part = count(query.get("part"));
    if (!(part >= 1 && part <= parts)) return no(400, "There is no such part.");
    const due = part < parts ? OUTPUT_PART_BYTES : size - OUTPUT_PART_BYTES * (parts - 1);
    if (!body || length !== due) return no(400, "The part has the wrong size.");
    const { etag } = await pending.uploadPart(part, body.pipeThrough(new FixedLengthStream(due)));
    return Response.json({ etag });
  }
  const etags = await request.json().then((value) => (value as { parts?: unknown }).parts, () => null);
  if (!Array.isArray(etags) || etags.length !== parts || !etags.every((etag) => typeof etag === "string" && etag.length <= 200)) return no(400, "Some parts are missing.");
  await pending.complete(etags.map((etag: string, i) => ({ partNumber: i + 1, etag })));
  return hand(true);
}
