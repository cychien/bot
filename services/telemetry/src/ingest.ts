// OTLP/HTTP JSON logs from a machine, kept as one row of names and numbers per record. Moved unchanged from the
// gateway, except that a `gateway.call` record is dropped: those rows come only from the gateway, over RPC.
import { CALL_EVENT, MAX_TEXT, json } from "./util";

const MAX_BYTES = 1_000_000;
const MAX_RECORDS = 2000;
// Text that could carry what a user typed or a file held; only names and numbers are kept.
const PRIVATE_TEXT = /prompt|text|content|body|command|input$|parameters|response|output$|email|user\.|account|organization|error_message|path/i;

type AnyValue = {
  stringValue?: string;
  boolValue?: boolean;
  intValue?: string | number;
  doubleValue?: number;
  arrayValue?: unknown;
  kvlistValue?: unknown;
  bytesValue?: string;
};
type KeyValue = { key: string; value?: AnyValue };
type LogRecord = { timeUnixNano?: string | number; observedTimeUnixNano?: string | number; body?: AnyValue; attributes?: KeyValue[] };
type LogsRequest = {
  resourceLogs?: { resource?: { attributes?: KeyValue[] }; scopeLogs?: { logRecords?: LogRecord[] }[] }[];
};

const COLUMNS = {
  session: ["session.id"],
  agent: ["agent"],
  tool: ["tool_name", "tool"],
  skill: ["skill", "skill_name"],
  model: ["model"],
  cost_usd: ["cost_usd"],
  input_tokens: ["input_tokens"],
  output_tokens: ["output_tokens"],
  duration_ms: ["duration_ms"],
  success: ["success"],
} as const;
const CLAIMED = new Set<string>(["event.name", ...Object.values(COLUMNS).flat()]);

function plain(value: AnyValue | undefined): string | number | boolean | null {
  if (!value) return null;
  if (value.stringValue !== undefined) return value.stringValue;
  if (value.boolValue !== undefined) return value.boolValue;
  if (value.intValue !== undefined) return Number(value.intValue);
  if (value.doubleValue !== undefined) return value.doubleValue;
  return null;
}

function attributes(list: KeyValue[] | undefined): Map<string, string | number | boolean> {
  const found = new Map<string, string | number | boolean>();
  for (const { key, value } of list ?? []) {
    const v = plain(value);
    if (v === null || typeof key !== "string") continue;
    if (typeof v === "string" && PRIVATE_TEXT.test(key)) continue;
    found.set(key, typeof v === "string" ? v.slice(0, MAX_TEXT) : v);
  }
  return found;
}

function first(attrs: Map<string, string | number | boolean>, keys: readonly string[]) {
  for (const key of keys) if (attrs.has(key)) return attrs.get(key)!;
  return null;
}

function number(value: string | number | boolean | null): number | null {
  if (value === null || typeof value === "boolean") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function flag(value: string | number | boolean | null): number | null {
  if (value === null) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  return value === "true" || value === 1 ? 1 : value === "false" || value === 0 ? 0 : null;
}

function millis(nanos: string | number | undefined): number | null {
  if (nanos === undefined || nanos === null || nanos === "" || nanos === "0" || nanos === 0) return null;
  const n = Number(BigInt(String(nanos)) / 1_000_000n);
  return Number.isFinite(n) ? n : null;
}

/** OTLP logs from `machine`, a name the gateway gave a bot token: one `events` row per record with an event name. */
export async function ingest(request: Request, db: D1Database, machine: string): Promise<Response> {
  if (!(request.headers.get("content-type") ?? "").includes("application/json")) {
    return json({ error: "unsupported_media_type", message: "Send OTLP logs as http/json (OTEL_EXPORTER_OTLP_PROTOCOL=http/json)." }, 415);
  }
  const text = await request.text();
  if (text.length > MAX_BYTES) return json({ error: "too_large", message: `Send at most ${MAX_BYTES} bytes per request.` }, 413);
  let body: LogsRequest;
  try {
    body = JSON.parse(text) as LogsRequest;
  } catch {
    return json({ error: "invalid_json", message: "The body must be an OTLP ExportLogsServiceRequest in JSON." }, 400);
  }
  const received = Date.now();
  const rows: unknown[][] = [];
  for (const resourceLog of body.resourceLogs ?? []) {
    const source = plain(resourceLog.resource?.attributes?.find((a) => a.key === "service.name")?.value);
    for (const scope of resourceLog.scopeLogs ?? []) {
      for (const record of scope.logRecords ?? []) {
        if (rows.length >= MAX_RECORDS) {
          return json({ error: "too_large", message: `Send at most ${MAX_RECORDS} log records per request.` }, 413);
        }
        const attrs = attributes(record.attributes);
        const event = attrs.get("event.name") ?? plain(record.body);
        if (typeof event !== "string" || !event || event === CALL_EVENT) continue;
        const column = (name: keyof typeof COLUMNS) => first(attrs, COLUMNS[name]);
        const rest = Object.fromEntries([...attrs].filter(([key]) => !CLAIMED.has(key)));
        rows.push([
          millis(record.timeUnixNano) ?? millis(record.observedTimeUnixNano) ?? received,
          received,
          machine,
          typeof source === "string" ? source : null,
          event.slice(0, MAX_TEXT),
          ...(["session", "agent", "tool", "skill", "model"] as const).map((name) => {
            const v = column(name);
            return v === null ? null : String(v);
          }),
          ...(["cost_usd", "input_tokens", "output_tokens", "duration_ms"] as const).map((name) => number(column(name))),
          flag(column("success")),
          JSON.stringify(rest),
        ]);
      }
    }
  }
  if (rows.length) {
    const insert = db.prepare(
      "INSERT INTO events (ts, received, machine, source, event, session, agent, tool, skill, model, cost_usd, input_tokens, output_tokens, duration_ms, success, attrs) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    await db.batch(rows.map((row) => insert.bind(...row)));
  }
  return json({ partialSuccess: {} });
}
