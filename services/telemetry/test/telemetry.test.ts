import { applyD1Migrations, env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { accountId } from "../../gateway/src/identity";
import type { CallRecord, TelemetryContract, UsageSummary } from "../src/contract";

const ORIGIN = "https://telemetry.example.com";
const TOKEN = "bot-token";
const rpc = (exports as unknown as { TelemetryRpc: TelemetryContract }).TelemetryRpc;

const str = (key: string, value: string) => ({ key, value: { stringValue: value } });
const num = (key: string, value: number) => ({ key, value: { doubleValue: value } });
const logs = (service: string, records: unknown[]) => ({
  resourceLogs: [{ resource: { attributes: [str("service.name", service)] }, scopeLogs: [{ scope: { name: "test" }, logRecords: records }] }],
});
const send = (body: unknown, init: RequestInit = {}) =>
  exports.default.fetch(
    new Request(`${ORIGIN}/otlp/v1/logs`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      ...init,
    }),
  );
const rows = async () => (await env.EVENTS.prepare("SELECT * FROM events ORDER BY ts, id").all<Record<string, any>>()).results;

beforeAll(async () => {
  await applyD1Migrations(env.EVENTS, env.TEST_MIGRATIONS);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await env.EVENTS.exec("DELETE FROM events");
});

describe("OTLP logs", () => {
  it("keeps each OTLP log record's names and numbers, never its text", async () => {
    const answer = await send(
      logs("claude-code", [
        {
          timeUnixNano: "1764570000000000000",
          body: { stringValue: "claude_code.api_request" },
          attributes: [
            str("event.name", "api_request"), str("session.id", "s-1"), str("model", "claude-opus-5-5"), str("cost_usd", "0.0123"),
            str("input_tokens", "1200"), str("output_tokens", "80"), str("prompt", "my secret plan"), str("user.email", "me@example.com"),
          ],
        },
        {
          timeUnixNano: "1764570001000000000",
          body: { stringValue: "claude_code.tool_result" },
          attributes: [
            str("event.name", "tool_result"), str("session.id", "s-1"), str("tool_name", "Bash"), str("success", "false"),
            num("duration_ms", 812.5), str("tool_input", '{"command":"cat .env"}'), num("tool_input_size_bytes", 40),
          ],
        },
      ]),
    );
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ partialSuccess: {} });
    const [request, tool] = await rows();
    expect(request).toMatchObject({ machine: "laptop", source: "claude-code", event: "api_request", session: "s-1", model: "claude-opus-5-5",
      cost_usd: 0.0123, input_tokens: 1200, output_tokens: 80, ts: 1764570000000 });
    expect(tool).toMatchObject({ event: "tool_result", tool: "Bash", success: 0, duration_ms: 812.5 });
    const stored = JSON.stringify(await rows());
    for (const text of ["my secret plan", "me@example.com", "cat .env"]) expect(stored).not.toContain(text);
    expect(JSON.parse(tool.attrs)).toEqual({ tool_input_size_bytes: 40 });
  });

  it("takes a skills hook event with its skill and agent", async () => {
    await send(logs("bot-hooks", [{ timeUnixNano: "1764570002000000000", attributes: [
      str("event.name", "bot.tool_start"), str("session.id", "s-2"), str("agent", "codex"), str("tool", "Skill"), str("skill", "reflect"),
    ] }]));
    expect((await rows())[0]).toMatchObject({ source: "bot-hooks", event: "bot.tool_start", agent: "codex", tool: "Skill", skill: "reflect" });
  });

  it("refuses an unknown machine, protobuf, and an oversized batch", async () => {
    expect((await send(logs("x", []), { headers: { "content-type": "application/json" } })).status).toBe(401);
    expect((await send(logs("x", []), { headers: { authorization: "Bearer sg_wrong", "content-type": "application/json" } })).status).toBe(401);
    const proto = await send(logs("x", []), { headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/x-protobuf" } });
    expect(proto.status).toBe(415);
    expect(((await proto.json()) as { message: string }).message).toContain("http/json");
    const many = Array.from({ length: 2001 }, (_, n) => ({ timeUnixNano: String(n), attributes: [str("event.name", "x")] }));
    expect((await send(logs("x", many))).status).toBe(413);
    expect(await rows()).toEqual([]);
  });

  it("never takes a gateway.call record from a machine: only the gateway writes those", async () => {
    await send(logs("gateway", [
      { timeUnixNano: "1764570003000000000", attributes: [str("event.name", "gateway.call"), str("tool", "serp"), str("cost_usd", "9")] },
      { timeUnixNano: "1764570004000000000", attributes: [str("event.name", "bot.tool_end")] },
      ...["chat.turn", "chat.browser"].map((name) => ({ attributes: [str("event.name", name)] })),
    ]));
    expect((await rows()).map((r) => r.event)).toEqual(["bot.tool_end"]);
  });

  it("answers the gateway's forwarded logs exactly as its own route, under the machine the gateway named", async () => {
    const forwarded = new Request(`${ORIGIN}/otlp/v1/logs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(logs("claude-code", [{ timeUnixNano: "1764570005000000000", attributes: [str("event.name", "user_prompt")] }])),
    });
    const answer = await rpc.ingestLogs(forwarded, "desktop");
    expect([answer.status, await answer.json()]).toEqual([200, { partialSuccess: {} }]);
    expect((await rows()).map((r) => [r.machine, r.event])).toEqual([["desktop", "user_prompt"]]);
    const proto = await rpc.ingestLogs(new Request(ORIGIN, { method: "POST", headers: { "content-type": "application/x-protobuf" }, body: "x" }), "desktop");
    expect(proto.status).toBe(415);
  });
});

describe("gateway.call rows", () => {
  const call = (over: Partial<CallRecord> = {}): CallRecord => ({
    machine: "laptop",
    session: "s-1",
    agent: "claude",
    operation: "search-volume",
    provider: "dataforseo",
    via: "ticket",
    estimateUsd: 0.09,
    chargedUsd: null,
    ok: true,
    status: 200,
    started: Date.now() - 50,
    ...over,
  });

  it("count each outcome at what it cost: charged, else the estimate when it ran or may have run, else nothing", async () => {
    await rpc.recordCall(call({ operation: "a-ok-estimate" }));
    await rpc.recordCall(call({ operation: "b-ok-charged", chargedUsd: 0.075 }));
    await rpc.recordCall(call({ operation: "c-failed", ok: false, status: 500 }));
    await rpc.recordCall(call({ operation: "d-failed-charged", ok: false, chargedUsd: 0.01, status: 200 }));
    await rpc.recordCall(call({ operation: "e-uncertain", ok: null, status: null, relayedBy: "tools", session: null, agent: null }));
    const found = (await env.EVENTS.prepare("SELECT * FROM events ORDER BY tool").all<Record<string, any>>()).results;
    expect(found.map((r) => [r.tool, r.cost_usd, r.success, r.source, r.event, r.machine, r.session, r.agent])).toEqual([
      ["a-ok-estimate", 0.09, 1, "gateway", "gateway.call", "laptop", "s-1", "claude"],
      ["b-ok-charged", 0.075, 1, "gateway", "gateway.call", "laptop", "s-1", "claude"],
      ["c-failed", 0, 0, "gateway", "gateway.call", "laptop", "s-1", "claude"],
      ["d-failed-charged", 0.01, 0, "gateway", "gateway.call", "laptop", "s-1", "claude"],
      ["e-uncertain", 0.09, null, "gateway", "gateway.call", "laptop", null, null],
    ]);
    expect(found.every((r) => r.duration_ms >= 50)).toBe(true);
    expect(JSON.parse(found[0].attrs)).toEqual({ provider: "dataforseo", via: "ticket", estimate_usd: 0.09, status: 200 });
    expect(JSON.parse(found[4].attrs)).toEqual({ provider: "dataforseo", via: "ticket", estimate_usd: 0.09, status: null, relayed_by: "tools" });
  });

  it("scopes both latency views to the bot and leaves usage and billing untouched", async () => {
    const ts = Date.now();
    const account = "owner" as import("../../gateway/src/identity").AccountId;
    for (const event of ["chat.turn", "chat.browser"] as const) {
      await rpc.recordLatency({ account, bot: "laptop", machine: "laptop", ts, event, model: "gpt-6-luna", durationMs: 1250, success: true, attrs: { started_ms: 103, process: "reused" } });
    }
    const query = { since: ts, until: ts + 1, session: null, event: null, before: null };
    expect((await rpc.events({ account, bot: "laptop" as import("../../gateway/src/identity").BotId }, query)).rows).toHaveLength(2);
    expect((await rpc.events({ account, bot: "other" as import("../../gateway/src/identity").BotId }, query)).rows).toEqual([]);
    expect(await rpc.usage(query)).toMatchObject({ model: { requests: 0 }, calls: { total: 0 } });
  });

  it("counts an account's messages by the quarter hour, once each, and no other account's", async () => {
    const [dana, eva] = ["aaaaaaaaaaaaaaaa", "abbbbbbbbbbbbbbb"].map((id) => accountId(id));
    const quarter = 900_000;
    const at = 1_800_000 * quarter / 1000;
    const sent = (account: typeof dana, ts: number, event: "chat.turn" | "chat.browser" = "chat.turn") =>
      rpc.recordLatency({ account, bot: "garden", machine: "bot-x", ts, event, model: null, durationMs: 1, success: false, attrs: {} });
    for (const ts of [at - 1, at, at + quarter - 1, at + quarter, at + 3 * quarter]) await sent(dana, ts);
    await sent(dana, at, "chat.browser");
    await sent(eva, at);
    expect(await rpc.messages({ account: dana, bot: null }, { since: at, until: at + 3 * quarter })).toEqual([{ at, messages: 2 }, { at: at + quarter, messages: 1 }]);
  });

  it("separates model proxy preparation from the upstream wait for headers", async () => {
    await rpc.recordCall(call({ operation: "model.chatgpt", modelTiming: { source: "shared", gatewayMs: 8, upstreamHeadersMs: 239 } }));
    const { attrs } = (await env.EVENTS.prepare("SELECT attrs FROM events").first<{ attrs: string }>())!;
    expect(JSON.parse(attrs)).toMatchObject({ gateway_ms: 8, upstream_headers_ms: 239, credential_source: "shared" });
  });

  it("keep a subject and cut long text to 200 characters", async () => {
    await rpc.recordCall(call({ operation: "installation-token.read", provider: "github", via: "free", estimateUsd: 0, subject: "cychien/site", session: "s".repeat(300) }));
    const [row] = await rows();
    expect(row.session).toBe("s".repeat(200));
    expect(JSON.parse(row.attrs)).toEqual({ provider: "github", via: "free", estimate_usd: 0, status: 200, subject: "cychien/site" });
  });

  it("are never an error for the caller: a row that cannot be written is logged", async () => {
    const logged: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => void logged.push(String(line)));
    await expect(rpc.recordCall(call({ machine: null as unknown as string }))).resolves.toBeUndefined();
    expect(await rows()).toEqual([]);
    expect(logged.map((line) => JSON.parse(line))).toEqual([
      { "event.name": "telemetry.record_failed", operation: "search-volume", error: expect.stringContaining("NOT NULL") },
    ]);
  });
});

describe("usage", () => {
  const T = 1_764_547_200_000;
  const DAY = 86_400_000;
  type Seed = { ts: number; event: string; source: string; session: string | null; tool?: string; cost?: number | null; input?: number; output?: number; success?: number | null };
  const seed = async (list: Seed[]) => {
    const insert = env.EVENTS.prepare(
      "INSERT INTO events (ts, received, machine, source, event, session, tool, cost_usd, input_tokens, output_tokens, success, attrs) VALUES (?, ?, 'laptop', ?, ?, ?, ?, ?, ?, ?, ?, '{}')",
    );
    await env.EVENTS.batch(list.map((r) => insert.bind(r.ts, r.ts, r.source, r.event, r.session, r.tool ?? null, r.cost ?? null, r.input ?? null, r.output ?? null, r.success ?? null)));
  };
  const model = (ts: number, session: string, cost: number, input: number, output: number, event = "api_request"): Seed =>
    ({ ts, event, source: "claude-code", session, cost, input, output });
  const gatewayCall = (ts: number, session: string, tool: string, cost: number, success: number | null, source = "gateway"): Seed =>
    ({ ts, event: "gateway.call", source, session, tool, cost, success });

  beforeEach(async () => {
    await seed([
      model(T + 1000, "s-1", 0.5, 1000, 100),
      model(T + 2000, "s-1", 0.25, 400, 50),
      model(T + 3000, "s-2", 0.125, 200, 25, "claude_code.api_request"),
      model(T - 1, "s-1", 4, 1, 1),
      model(T + DAY, "s-1", 8, 9999, 9999),
      { ts: T + 4000, event: "bot.session_end", source: "bot-hooks", session: "s-1", cost: 2, input: 5000, output: 5000 },
      { ts: T + 5000, event: "tool_result", source: "claude-code", session: "s-1", tool: "Bash", success: 1 },
      gatewayCall(T + 10, "s-1", "serp", 0.25, 1),
      gatewayCall(T + 20, "s-2", "serp", 0, 0),
      gatewayCall(T + 30, "s-1", "search-volume", 0.25, 1),
      gatewayCall(T + 40, "s-1", "gsc-query", 0.125, 1),
      gatewayCall(T + 50, "s-2", "keyword-ideas", 0.125, null),
      gatewayCall(T + 60, "s-1", "serp", 7, 1, "claude-code"),
      gatewayCall(T + DAY, "s-1", "serp", 3, 1),
    ]);
  });

  it("totals a day's model usage from api_request rows only, and its calls by operation, cost first, then count, then name", async () => {
    expect(await rpc.usage({ since: T, until: T + DAY, session: null })).toEqual({
      model: { apiEquivalentUsd: 0.875, inputTokens: 1600, outputTokens: 175, requests: 3, sessions: 2 },
      calls: {
        total: 5,
        failed: 1,
        uncertain: 1,
        byOperation: [
          { operation: "serp", calls: 2, costUsd: 0.25 },
          { operation: "search-volume", calls: 1, costUsd: 0.25 },
          { operation: "gsc-query", calls: 1, costUsd: 0.125 },
          { operation: "keyword-ideas", calls: 1, costUsd: 0.125 },
        ],
      },
    } satisfies UsageSummary);
  });

  it("narrows to one session", async () => {
    expect(await rpc.usage({ since: T, until: T + DAY, session: "s-1" })).toEqual({
      model: { apiEquivalentUsd: 0.75, inputTokens: 1400, outputTokens: 150, requests: 2, sessions: 1 },
      calls: {
        total: 3,
        failed: 0,
        uncertain: 0,
        byOperation: [
          { operation: "search-volume", calls: 1, costUsd: 0.25 },
          { operation: "serp", calls: 1, costUsd: 0.25 },
          { operation: "gsc-query", calls: 1, costUsd: 0.125 },
        ],
      },
    });
    expect(await rpc.usage({ since: T, until: T + DAY, session: "s-2" })).toEqual({
      model: { apiEquivalentUsd: 0.125, inputTokens: 200, outputTokens: 25, requests: 1, sessions: 1 },
      calls: {
        total: 2,
        failed: 1,
        uncertain: 1,
        byOperation: [
          { operation: "keyword-ideas", calls: 1, costUsd: 0.125 },
          { operation: "serp", calls: 1, costUsd: 0 },
        ],
      },
    });
  });

  it("answers zeros for a range with nothing in it", async () => {
    const empty = { model: { apiEquivalentUsd: 0, inputTokens: 0, outputTokens: 0, requests: 0, sessions: 0 }, calls: { total: 0, failed: 0, uncertain: 0, byOperation: [] } };
    expect(await rpc.usage({ since: T + 10 * DAY, until: T + 11 * DAY, session: null })).toEqual(empty);
    expect(await rpc.usage({ since: T + 1000, until: T + 1000, session: null })).toEqual(empty);
    expect(await rpc.usage({ since: T, until: T + DAY, session: "s-unknown" })).toEqual(empty);
  });

  it("counts the api_request records Claude Code sends, as ingestion stores them", async () => {
    await send(logs("claude-code", [{
      timeUnixNano: String(BigInt(T + 6000) * 1_000_000n),
      body: { stringValue: "claude_code.api_request" },
      attributes: [str("event.name", "api_request"), str("session.id", "s-3"), str("cost_usd", "0.0625"), str("input_tokens", "10"), str("output_tokens", "5")],
    }]));
    expect((await rpc.usage({ since: T, until: T + DAY, session: "s-3" })).model).toEqual({ apiEquivalentUsd: 0.0625, inputTokens: 10, outputTokens: 5, requests: 1, sessions: 1 });
  });
});
