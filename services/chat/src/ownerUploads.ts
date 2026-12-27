import { attachmentKey, isBotAttachment } from "./attachments";
import { expireAttachments, LARGE_UPLOADS, type MessageView } from "./clientwire";
import { partProblem, uploadParts } from "./multipart";
import { SMALL_FILE_MAX_BYTES, type AttachmentRef, FILE_MAX_BYTES } from "./wire";

const HOUR = 60 * 60_000;
const WINDOW = LARGE_UPLOADS.days * 24 * HOUR;
const RESERVATION = 2 * HOUR;
const ALLOWANCE = LARGE_UPLOADS.allowanceGB * 1024 ** 3;
const KEPT = LARGE_UPLOADS.retainedGB * 1024 ** 3;
const MAX_WRITES = 4096;
const tooMany = { status: 429, error: "Too many large file upload attempts. Please try later." };

type Row = {
  id: string;
  key: string;
  mime: string;
  size: number;
  upload: string | null;
  parts: string;
  state: "pending" | "cancelled" | "draft" | "stored" | "removing" | "quota_only";
  at: number;
  due: number;
};

type Start = { op: "start"; bot: string; name: string; size: number; mime: string };
export type UploadAction = Start | { op: "finish"; parts: unknown } | { op: "cancel" };

type Result = AttachmentRef | { ok: true } | { status: number; error: string };

const unavailable = { status: 410, error: "This upload expired. Attach the file again." };

function reference({ key, mime, size }: Row): AttachmentRef {
  return { key, mime, size, name: key.split("/").at(-1)! };
}

export class OwnerUploads {
  private readonly busy = new Map<string, Promise<void>>();

  constructor(private readonly sql: SqlStorage, private readonly bucket: R2Bucket | undefined) {}

  private find(id: string): Row | undefined {
    return this.sql.exec<Row>("SELECT * FROM owner_uploads WHERE id = ?", id).toArray()[0];
  }

  owns(key: string): boolean {
    return this.sql.exec("SELECT 1 FROM owner_uploads WHERE key = ?", key).toArray().length > 0;
  }

  private chargeWrite(now: number): boolean {
    const hour = Math.floor(now / HOUR);
    this.sql.exec("DELETE FROM upload_requests WHERE hour < ?", hour - WINDOW / HOUR);
    if (this.sql.exec<{ n: number }>("SELECT COALESCE(SUM(writes), 0) AS n FROM upload_requests").one().n >= MAX_WRITES) return false;
    this.sql.exec("INSERT INTO upload_requests VALUES (?, 1) ON CONFLICT(hour) DO UPDATE SET writes = writes + 1", hour);
    return true;
  }

  pending(id: string, part: number, length: number) {
    const row = this.find(id);
    const now = Date.now();
    if (row?.state !== "pending" || !row.upload || row.due <= now) return null;
    const error = partProblem(row.size, part, length);
    if (error) return { status: 400, error };
    const attempts: Record<number, number> = JSON.parse(row.parts);
    const count = attempts[part] ?? 0;
    if (count >= 3 || !this.chargeWrite(now)) return tooMany;
    attempts[part] = count + 1;
    this.sql.exec("UPDATE owner_uploads SET parts = ? WHERE id = ?", JSON.stringify(attempts), id);
    return { key: row.key, upload: row.upload, size: row.size };
  }

  withAvailability(messages: MessageView[]): MessageView[] {
    const missing = new Set<string>();
    for (const message of messages) {
      if (message.role !== "owner") continue;
      for (const file of message.attachments) if (file.size > SMALL_FILE_MAX_BYTES) missing.add(file.key);
    }
    if (!missing.size) return messages;
    const available = this.sql.exec<{ key: string }>(
      "SELECT key FROM owner_uploads WHERE key IN (SELECT value FROM json_each(?)) AND state IN ('stored', 'removing')",
      JSON.stringify([...missing]),
    );
    for (const file of available) missing.delete(file.key);
    return missing.size ? expireAttachments(messages, missing) : messages;
  }

  attach(files: AttachmentRef[], now: number): boolean {
    const drafts: string[] = [];
    for (const file of files) {
      const row = this.sql.exec<Row>("SELECT * FROM owner_uploads WHERE key = ?", file.key).toArray()[0];
      if (!row) {
        if (file.size > SMALL_FILE_MAX_BYTES) return false;
        continue;
      }
      if ((row.state !== "draft" && row.state !== "stored") || row.due <= now ||
          row.size !== file.size || row.mime !== file.mime || reference(row).name !== file.name) return false;
      if (row.state === "draft") drafts.push(row.id);
    }
    if (!drafts.length) return true;
    this.sql.exec("UPDATE owner_uploads SET state = 'stored', due = ? WHERE id IN (SELECT value FROM json_each(?))",
      now + WINDOW, JSON.stringify(drafts));
    this.sql.exec(
      `UPDATE owner_uploads SET state = 'removing', due = ? WHERE id IN (
        SELECT id FROM (SELECT id, SUM(size) OVER (ORDER BY due DESC, rowid DESC) AS kept FROM owner_uploads WHERE state = 'stored') WHERE kept > ?
      )`, now, KEPT,
    );
    return true;
  }

  private async serialized<T>(id: string, run: (row: Row | undefined) => Promise<T>): Promise<T> {
    while (this.busy.has(id)) await this.busy.get(id);
    const work = run(this.find(id));
    this.busy.set(id, work.then(() => {}, () => {}));
    try {
      return await work;
    } finally {
      this.busy.delete(id);
    }
  }

  async change(account: string, id: string, action: UploadAction): Promise<Result> {
    const bucket = this.bucket;
    if (!bucket) return { status: 503, error: "Attachments are not set up." };
    return this.serialized<Result>(id, async row => {
      const now = Date.now();
      if (action.op === "cancel") {
        if (row?.state === "pending" || row?.state === "draft") await this.discard(bucket, row, now);
        return { ok: true };
      }
      if (row && (row.due <= now || (row.state !== "pending" && row.state !== "draft" && row.state !== "stored"))) return unavailable;
      if (action.op === "start") {
        const key = this.reserveUpload(account, id, action, row, now);
        if (typeof key !== "string") return key;
        const pending = await bucket.createMultipartUpload(key, { httpMetadata: { contentType: action.mime } });
        this.sql.exec("UPDATE owner_uploads SET upload = ? WHERE id = ?", pending.uploadId, id);
        return { ok: true };
      }
      if (row?.state === "draft" || row?.state === "stored") return reference(row);
      if (!row?.upload) return unavailable;
      const parts = uploadParts(action.parts, row.size);
      if (!parts) return { status: 400, error: "Some parts are missing." };
      if (!this.chargeWrite(now)) return tooMany;
      const upload = bucket.resumeMultipartUpload(row.key, row.upload);
      try {
        await upload.complete(parts);
      } catch (error) {
        // R2 may have committed before the response was lost.
        if ((await bucket.head(row.key))?.size !== row.size) throw error;
      }
      const at = Date.now();
      this.sql.exec("UPDATE owner_uploads SET state = 'draft', upload = NULL, at = ?, due = ? WHERE id = ?",
        at, at + LARGE_UPLOADS.draftHours * HOUR, id);
      return reference(row);
    });
  }

  private reserveUpload(account: string, id: string, { name, bot, size, mime }: Start, row: Row | undefined, now: number): string | Result {
    if (row) {
      if (!isBotAttachment(row.key, account, bot) || reference(row).name !== name || row.size !== size || row.mime !== mime) {
        return { status: 409, error: "This upload belongs to a different file." };
      }
      if (row.state === "draft" || row.state === "stored") return reference(row);
      if (row.upload) return { ok: true };
    }
    const key = row?.key ?? attachmentKey(account, bot, name);
    if (!row) {
      if (size <= SMALL_FILE_MAX_BYTES || size > FILE_MAX_BYTES) return { status: 413, error: "Invalid upload size." };
      const { used } = this.sql.exec<{ used: number }>(
        `SELECT COALESCE(SUM(size), 0) AS used FROM owner_uploads
         WHERE at > ? AND state != 'cancelled' AND (state != 'pending' OR due > ?)`, now - WINDOW, now,
      ).one();
      if (used + size > ALLOWANCE) {
        const left = Math.floor((ALLOWANCE - used) / 1024 ** 2);
        const room = left > 25 ? `You have ${left} MB left for large files.` : "You can still attach files up to 25 MB each.";
        return { status: 429, error: `Files over 25 MB share ${LARGE_UPLOADS.allowanceGB} GB per ${LARGE_UPLOADS.days} days. ${room}` };
      }
    }
    if (!this.chargeWrite(now)) return tooMany;
    if (!row) {
      this.sql.exec("INSERT INTO owner_uploads (id, key, mime, size, state, at, due) VALUES (?, ?, ?, ?, 'pending', ?, ?)",
        id, key, mime, size, now, now + RESERVATION);
    }
    return key;
  }

  nextDue(): number | null {
    return this.sql.exec<{ due: number | null }>("SELECT MIN(due) AS due FROM owner_uploads").one().due;
  }

  async sweep(now: number): Promise<string[]> {
    const bucket = this.bucket;
    const expired: string[] = [];
    const due = this.sql.exec<{ id: string }>("SELECT id FROM owner_uploads WHERE due <= ? ORDER BY due LIMIT 32", now).toArray();
    for (const { id } of due) {
      await this.serialized(id, async row => {
        if (!row || row.due > now) return;
        if (row.state === "removing" && row.at + WINDOW > now && this.inUse(row.key)) {
          this.sql.exec("UPDATE owner_uploads SET due = ? WHERE id = ?", Math.min(row.at + WINDOW, now + HOUR), id);
          return;
        }
        if (!bucket) {
          this.sql.exec("UPDATE owner_uploads SET due = ? WHERE id = ?", now + 60_000, id);
          return;
        }
        await this.discard(bucket, row, now);
        if (row.state === "stored" || row.state === "removing") expired.push(row.key);
      }).catch(error => console.error("Upload cleanup failed", error));
    }
    return expired;
  }

  private inUse(key: string): boolean {
    return this.sql.exec(
      `SELECT 1 FROM turns, json_each(turns.attachments) file
       WHERE turns.state != 'finished' AND json_extract(file.value, '$.key') = ? LIMIT 1`, key,
    ).toArray().length > 0;
  }

  private async discard(bucket: R2Bucket, row: Row, now: number): Promise<void> {
    if (row.state !== "quota_only") {
      const state = row.state === "pending" || row.state === "cancelled" ? "cancelled" : "removing";
      this.sql.exec("UPDATE owner_uploads SET state = ?, due = ? WHERE id = ?", state, now + 60_000, row.id);
      if (row.upload) await bucket.resumeMultipartUpload(row.key, row.upload).abort();
      await bucket.delete(row.key);
    }
    if ((row.state === "draft" || row.state === "removing") && row.at + WINDOW > now) {
      this.sql.exec("UPDATE owner_uploads SET state = 'quota_only', due = ?, parts = '{}' WHERE id = ?", row.at + WINDOW, row.id);
    } else {
      this.sql.exec("DELETE FROM owner_uploads WHERE id = ?", row.id);
    }
  }
}
