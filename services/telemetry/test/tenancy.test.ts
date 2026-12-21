import { applyD1Migrations, env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";
import { accountId, type BotId } from "../../gateway/src/identity";
import type { EventPage, TelemetryContract } from "../src/contract";

const rpc = (exports as unknown as { TelemetryRpc: TelemetryContract }).TelemetryRpc;
const account = accountId("aaaaaaaaaaaaaaaa");
const bot = "laptop" as BotId;
const range = { since: 0, until: 10000, session: null };
const query = { ...range, event: null, before: null };
const attr = (key: string, stringValue: string) => ({ key, value: { stringValue } });
const payload = (name: string) => JSON.stringify({ resourceLogs: [{ scopeLogs: [{ logRecords: [{
  timeUnixNano: "9000000",
  attributes: [attr("event.name", name), attr("account", "owner"), attr("bot", "other"), attr("secret", "ignored")],
}] }] }] });
const send = (token: string, name: string) => exports.default.fetch(new Request("https://tel.test/otlp/v1/logs", {
  method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" }, body: payload(name),
}));
const get = (token: string, params: string) => exports.default.fetch(new Request("https://tel.test/v1/events?" + params, {
  headers: { authorization: "Bearer " + token },
}));

beforeAll(async () => {
  await applyD1Migrations(env.EVENTS, env.TEST_MIGRATIONS.slice(0, 1));
  await env.EVENTS.exec("INSERT INTO events(ts, received, machine, event, attrs) VALUES (1,1,'bot-blog','old','{}'), (1,1,'project-site','old','{}')");
  await applyD1Migrations(env.EVENTS, env.TEST_MIGRATIONS);
});

it("a log lease only writes telemetry for its own bot", async ({ onTestFinished }) => {
  onTestFinished(async () => { await env.EVENTS.exec("DELETE FROM events WHERE event = 'scoped_test'"); });
  expect((await send("bks1.logs", "scoped_test")).status).toBe(200);
  expect((await send("bks1.tools", "scoped_test")).status).toBe(401);
  expect((await get("bks1.logs", "event=scoped_test")).status).toBe(401);
  expect((await rpc.events({ account, bot }, { ...query, event: "scoped_test" })).rows).toHaveLength(1);
});

it("keeps pre-migration history under the founder and maps Sprite names to Desk ids", async () => {
  await env.EVENTS.exec("INSERT INTO events(ts, received, machine, event, attrs) VALUES (2,2,'bot-blog','old','{}')");
  const old = { ...query, event: "old" };
  expect((await rpc.events({ account, bot: null }, old)).rows).toEqual([]);
  expect((await rpc.events({ account: accountId("owner"), bot: null }, old)).rows.map(r => r.bot)).toEqual(["blog", "site", "blog"]);
});

it("takes bot and account only from the token for both harnesses, events, calls and usage", async () => {
  expect((await send("bot-token", "api_request")).status).toBe(200);
  expect((await send("second", "api_request")).status).toBe(200);
  expect((await send("other", "codex.api_request")).status).toBe(200);
  const request = new Request("https://tel.test/", { method: "POST", headers: { "content-type": "application/json" }, body: payload("codex.tool_result") });
  expect((await rpc.ingestLogs(request, "other", { account, bot })).status).toBe(200);
  await rpc.recordCall({ account, bot, machine: "laptop", started: 8, agent: null, session: null, operation: "test", provider: "api",
    estimateUsd: 0, chargedUsd: 0, via: "free", ok: true, status: 200 });
  const page = await (await get("second", "account=owner&bot=other")).json<EventPage>();
  expect(page.rows.map(r => [r.bot, r.event])).toEqual([["laptop", "codex.tool_result"], ["laptop", "api_request"], ["laptop", "gateway.call"]]);
  expect(page.rows[0].attrs).toEqual({});
  expect((await rpc.usage(range, { account, bot })).model.requests).toBe(1);
  expect((await rpc.usage(range, { account, bot })).calls.total).toBe(1);
  expect((await rpc.usage(range, { account, bot: null })).model.requests).toBe(2);
  expect((await rpc.usage(range)).calls.total).toBe(0);
  expect((await get("unknown", "")).status).toBe(401);
  expect((await get("second", "before=bad")).status).toBe(400);
});

it("paginates equal timestamps without crossing bots or repeating the cursor", async () => {
  const insert = env.EVENTS.prepare("INSERT INTO events(account, machine, ts, received, event, attrs) VALUES (?, 'other', 10, 10, 'tie', '{}')");
  await env.EVENTS.batch(Array.from({ length: 201 }, () => insert.bind(account)));
  const first = await (await get("other", "event=tie")).json<EventPage>();
  const last = await (await get("other", "event=tie&before=" + first.next)).json<EventPage>();
  expect([first.rows.length, last.rows.length, last.next]).toEqual([200, 1, null]);
  expect(new Set([...first.rows, ...last.rows].map(r => r.id)).size).toBe(201);
});
