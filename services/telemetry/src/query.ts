import { accountId, type Identity } from "../../gateway/src/identity";
import { EVENTS_PAGE, type EventPage, type EventQuery, type EventRow, type MessageCount, type Scope } from "./contract";
import { json } from "./util";

export function scoped(db: D1Database, scope: Scope, select: string, where: string, tail: string, binds: unknown[]) {
  const account = accountId(scope.account);
  if (scope.bot !== null && !scope.bot) throw new Error("Invalid telemetry scope");
  const filter = scope.bot === null ? "" : " AND resolved_bot = ?2";
  return db.prepare(`SELECT ${select} FROM events WHERE account = ?1${filter}
    AND (?3 IS NULL OR machine = ?3) AND (${where}) ${tail}`)
    .bind(account, scope.bot, scope.legacyMachine ?? null, ...binds);
}

type Row = Omit<EventRow, "success" | "attrs"> & { success: number | null; attrs: string };

function cursor(before: string | null) {
  if (before === null) return [null, null];
  const parts = before.split(":");
  if (parts.length !== 2 || parts.some((s) => !/^\d+$/.test(s) || !Number.isSafeInteger(Number(s)))) return null;
  return parts.map(Number);
}

export async function events(db: D1Database, scope: Scope, query: EventQuery): Promise<EventPage> {
  const position = cursor(query.before);
  if (!position) throw new Error("Invalid cursor");
  const { results } = await scoped(db, scope,
    `CAST(id AS TEXT) AS id, ts, resolved_bot AS bot, source, event, session, tool, skill, model,
     cost_usd AS costUsd, input_tokens AS inputTokens, output_tokens AS outputTokens, duration_ms AS durationMs, success, attrs`,
    `ts >= ?4 AND ts < ?5 AND (?6 IS NULL OR event = ?6) AND (?7 IS NULL OR session = ?7)
     AND (?8 IS NULL OR (ts, id) < (?8, ?9))`,
    `ORDER BY ts DESC, events.id DESC LIMIT ${EVENTS_PAGE + 1}`,
    [query.since, query.until, query.event, query.session, ...position],
  ).all<Row>();
  const rows = results.slice(0, EVENTS_PAGE).map((r) => ({
    ...r, success: r.success === null ? null : Boolean(r.success), attrs: JSON.parse(r.attrs),
  }));
  const last = rows.at(-1);
  return { rows, next: last && results.length > EVENTS_PAGE ? `${last.ts}:${last.id}` : null };
}

const QUARTER_MS = 900_000;

export async function messages(db: D1Database, scope: Scope, { since, until }: { since: number; until: number }): Promise<MessageCount[]> {
  const { results } = await scoped(db, scope,
    `ts / ${QUARTER_MS} * ${QUARTER_MS} AS at, COUNT(*) AS messages`,
    "event = 'chat.turn' AND source = 'desk' AND ts >= ?4 AND ts < ?5",
    "GROUP BY 1 ORDER BY 1",
    [since, until],
  ).all<MessageCount>();
  return results;
}

export async function botEvents(request: Request, db: D1Database, who: Identity) {
  const params = new URL(request.url).searchParams;
  const since = Number(params.get("since") ?? 0);
  const until = Number(params.get("until") ?? Number.MAX_SAFE_INTEGER);
  const before = params.get("before");
  if (!Number.isSafeInteger(since) || !Number.isSafeInteger(until) || since < 0 || since > until || !cursor(before)) {
    return json({ error: "invalid_range_or_cursor" }, 400);
  }
  const page = await events(db, who, { since, until, event: params.get("event"), session: params.get("session"), before });
  return Response.json(page, { headers: { "cache-control": "private, no-store" } });
}
