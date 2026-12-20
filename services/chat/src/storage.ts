import type { BuckyAnswer } from "./wire";

const KEY = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,159}$/;
const fail = (text: string): BuckyAnswer => ({ ok: false, text });
const answer = (value: unknown): BuckyAnswer => ({ ok: true, text: JSON.stringify(value) });
const conflict = () => fail("This record changed. Get the latest version and merge before retrying.");
type Row = { key: string; value: string; version: string };
const record = ({ key, version, value }: Row) => ({ key, version, value: JSON.parse(value) });

export function storagePage(sql: SqlStorage, bot: string, prefix: unknown, after: unknown) {
  if (typeof prefix !== "string" || (prefix && !KEY.test(prefix)) || typeof after !== "string" || (after && (!KEY.test(after) || !after.startsWith(prefix)))) return null;
  const items = [];
  let bytes = 0;
  for (const row of sql.exec<Row>("SELECT key, value, version FROM bot_storage WHERE bot = ? AND key GLOB ? AND key > ? ORDER BY key LIMIT 51", bot, prefix + "*", after)) {
    bytes += row.value.length + row.key.length + 100;
    if (items.length === 50 || bytes > 48000) return { items, next: items.at(-1)!.key };
    items.push(record(row));
  }
  return { items, next: null };
}

export function storage(sql: SqlStorage, bot: string, args: Record<string, unknown>, request: string): BuckyAnswer {
  const { op, key, value, version, prefix = "", after = "" } = args;
  const allowed = op === "list" ? ["op", "prefix", "after"] : op === "get" ? ["op", "key"] : op === "delete" ? ["op", "key", "version"] : ["op", "key", "version", "value"];
  if (Object.keys(args).some((k) => !allowed.includes(k))) return fail("Unexpected storage argument.");
  if (op === "list") {
    const page = storagePage(sql, bot, prefix, after);
    return page ? answer(page) : fail("Check the prefix and cursor.");
  }
  if (typeof key !== "string" || !KEY.test(key)) return fail("Use a short record key like feedback/2026-12-18/E123.");
  const row = sql.exec<Row>("SELECT key, value, version FROM bot_storage WHERE bot = ? AND key = ?", bot, key).toArray()[0];
  if (op === "get") return answer(row ? record(row) : { key, version: null });
  if (op === "delete") {
    if (typeof version !== "string" || !version || (row && version !== row.version)) return conflict();
    sql.exec("DELETE FROM bot_storage WHERE bot = ? AND key = ?", bot, key);
    return answer({ key, version: null });
  }
  if (op !== "put" || value === undefined) return fail("Use get, list, put with a JSON value, or delete.");
  const encoded = JSON.stringify(value);
  if (new TextEncoder().encode(encoded).length > 16384) return fail("Keep each record within 16 KiB.");
  if (row?.version === request) return row.value === encoded ? answer(record(row)) : conflict();
  if ((row?.version ?? null) !== version) return conflict();
  if (!row && sql.exec("SELECT 1 FROM bot_storage WHERE bot = ? LIMIT 1 OFFSET 9999", bot).toArray().length) return fail("This bot has reached 10,000 records.");
  sql.exec("INSERT OR REPLACE INTO bot_storage(bot, key, value, version) VALUES (?, ?, ?, ?)", bot, key, encoded, request);
  return answer({ key, version: request, value });
}
