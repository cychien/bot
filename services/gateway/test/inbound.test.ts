import { applyD1Migrations, env, reset } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Arrival, Received } from "../src/connector";

const TOKEN = "abcdefghijklmnopqrstuvw2";
const HOOK = `/hooks/in/owner/${TOKEN}`;

let told: { account: string; kind: string; address: string; arrival: Arrival | null }[] = [];
let answer: Received | Error = "taken";

beforeEach(async () => {
  await applyD1Migrations(env.DIRECTORY, env.TEST_MIGRATIONS);
  told = [];
  answer = "taken";
  (env as { NOTICES?: unknown }).NOTICES = {
    received: async (account: string, kind: string, address: string, arrival: Arrival | null) => {
      told.push({ account, kind, address, arrival });
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
});

afterEach(async () => {
  vi.restoreAllMocks();
  await reset();
});

const send = (path: string, init: RequestInit = {}) => exports.default.fetch(new Request(`https://gw.example.com${path}`, init));
const post = (body: BodyInit, headers: Record<string, string> = {}, query = "") => send(HOOK + query, { method: "POST", body, headers });
const last = () => told.at(-1)!.arrival!;

describe("a service's notification to a bot's own URL", () => {
  it("is handed over whole, with its values by their path", async () => {
    const event = { type: "order.paid", data: { object: { id: 7, paid: true, note: null, items: [{ sku: "bean" }, { sku: "pea" }] } } };
    const response = await post(JSON.stringify(event), { "content-type": "application/json" });
    expect([response.status, await response.text()]).toEqual([200, ""]);
    expect(told).toEqual([{
      account: "owner", kind: "webhook", address: TOKEN,
      arrival: {
        id: expect.stringMatching(/^[0-9a-f-]{36}$/), from: null, text: JSON.stringify(event), at: expect.any(Number),
        fields: { type: "order.paid", "data.object.id": "7", "data.object.paid": "true", "data.object.items.0.sku": "bean", "data.object.items.1.sku": "pea" },
      },
    }]);
  });

  it("keeps what names the event beside the body, and drops secrets and plumbing", async () => {
    await post("{}", {
      "x-github-event": "issues", "x-github-delivery": "d-1", "x-hub-signature-256": "sha256=1", "x-gitlab-token": "t", "x-api-secret": "s", "x-forwarded-for": "1.2.3.4",
      authorization: "Bearer b", cookie: "a=b", "user-agent": "GitHub-Hookshot",
    }, "?for=orders");
    expect(last()).toMatchObject({ id: "d-1", fields: { "header.x-github-event": "issues", "header.x-github-delivery": "d-1", "query.for": "orders" } });
    expect(Object.keys(last().fields)).toHaveLength(3);
  });

  it("knows a repeated delivery by the sender's own id, and by nothing else", async () => {
    for (const id of ["msg_1", "msg_1", "no good id"]) await post("{}", { "webhook-id": id });
    const ids = told.map((t) => t.arrival!.id);
    expect(ids.slice(0, 2)).toEqual(["msg_1", "msg_1"]);
    expect(ids[2]).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("reads forms, JSON in a form, plain words and bytes", async () => {
    await post(new URLSearchParams({ From: "+886", Body: "Hi there" }));
    expect(last()).toMatchObject({ text: "From: +886\nBody: Hi there", fields: { From: "+886", Body: "Hi there" } });
    await post(new URLSearchParams({ payload: '{"action":"opened"}' }));
    expect(last()).toMatchObject({ text: '{"action":"opened"}', fields: { action: "opened" } });
    const form = new FormData();
    form.set("name", "Ana");
    form.set("photo", new File(["x"], "ana.png"));
    await post(form);
    expect(last()).toMatchObject({ text: "name: Ana\nphoto: ana.png", fields: { name: "Ana", photo: "ana.png" } });
    await post("The door is open", { "content-type": "text/plain" });
    expect(last()).toMatchObject({ text: "The door is open", fields: {} });
    await post(new Uint8Array([255, 254, 0]), { "content-type": "image/png" });
    expect(last()).toMatchObject({ text: "3 bytes of image/png", fields: {} });
    await post("{ not json", { "content-type": "application/json" });
    expect(last()).toMatchObject({ text: "{ not json", fields: {} });
  });

  it("takes the values nearest the top when there are too many, and none that is too long", async () => {
    await post(JSON.stringify({ deep: Object.fromEntries(Array.from({ length: 150 }, (_, i) => [`k${i}`, i])), long: "x".repeat(301), type: "big" }));
    const names = Object.keys(last().fields);
    expect(names).toHaveLength(100);
    expect(names[0]).toBe("type");
    expect(names).not.toContain("long");
  });

  it("refuses more than it can keep", async () => {
    expect((await post("x".repeat(262_145))).status).toBe(413);
    expect(told).toEqual([]);
  });

  it("answers so that the sender knows whether to send it again", async () => {
    const statuses: [Received | Error, number, string | null][] = [["unknown", 410, null], ["busy", 429, "60"], [new Error("down"), 503, "30"]];
    for (const [given, status, retry] of statuses) {
      answer = given;
      const response = await post("{}");
      expect([response.status, response.headers.get("retry-after")]).toEqual([status, retry]);
    }
  });

  it("wakes nothing for an account that does not exist, or for a link that someone opens", async () => {
    expect((await send(`/hooks/in/aaaaaaaaaaaaaaaa/${TOKEN}`, { method: "POST", body: "{}" })).status).toBe(410);
    expect((await send("/hooks/in/owner/short", { method: "POST", body: "{}" })).status).toBe(404);
    const opened = await send(HOOK);
    expect([opened.status, opened.headers.get("content-type")]).toEqual([200, "text/plain; charset=utf-8"]);
    expect((await send(HOOK, { method: "HEAD" })).status).toBe(200);
    expect(told).toEqual([]);
  });
});

describe("a service that first asks whether the address is real", () => {
  it.each([
    ["Meta and WebSub", () => send(`${HOOK}?hub.mode=subscribe&hub.challenge=42&hub.verify_token=x`), "42"],
    ["Dropbox", () => send(`${HOOK}?challenge=%3Cb%3E`), "<b>"],
    ["Microsoft Graph", () => send(`${HOOK}?validationToken=a%20b`, { method: "POST" }), "a b"],
  ])("%s", async (_, ask, echo) => {
    const response = await ask();
    expect([response.status, await response.text()]).toEqual([200, echo]);
    expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(told.map((t) => t.arrival)).toEqual([null]);
  });

  it("Slack, Lark and monday.com", async () => {
    for (const body of [{ type: "url_verification", token: "t", challenge: "c1" }, { challenge: "c1" }]) {
      expect(await (await post(JSON.stringify(body))).json()).toEqual({ challenge: "c1" });
    }
    expect(told.map((t) => t.arrival)).toEqual([null, null]);
    await post(JSON.stringify({ challenge: "30 days of beans", user: "Ana" }));
    expect(last().fields).toEqual({ challenge: "30 days of beans", user: "Ana" });
  });

  it("Asana", async () => {
    const response = await post("{}", { "x-hook-secret": "s3cret" });
    expect([response.status, response.headers.get("x-hook-secret")]).toEqual([200, "s3cret"]);
    expect(told.map((t) => t.arrival)).toEqual([null]);
  });

  it("gets nothing back at an address that no bot has", async () => {
    answer = "unknown";
    const response = await send(`${HOOK}?hub.challenge=42`);
    expect([response.status, await response.text()]).toEqual([410, ""]);
  });
});
