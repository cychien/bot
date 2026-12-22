import assert from "node:assert/strict";
import { test } from "node:test";
import { FRESH_MS, GatewayAuth } from "../src/machineauth.ts";

const AUTH = { claude: { env: { ANTHROPIC_BASE_URL: "https://gw/model/anthropic" } }, codex: null, git: {} };

test("asks the gateway with the bot token, holds the answer while fresh, and keeps it through a failed ask", async () => {
  let now = 1_000;
  const asked: { url: string; authorization: string }[] = [];
  let answer: () => Promise<Response> = async () => Response.json(AUTH);
  const auth = new GatewayAuth(new URL("https://gw.example.com/"), "bk1.token", async (url, init) => {
    asked.push({ url, authorization: new Headers(init.headers).get("authorization")! });
    return answer();
  }, () => now);
  assert.equal(auth.current(), null);
  await Promise.all([auth.ready(), auth.ready()]);
  assert.deepEqual(asked, [{ url: "https://gw.example.com/v1/machine/auth", authorization: "Bearer bk1.token" }]);
  assert.deepEqual(auth.current(), AUTH);
  now += FRESH_MS - 1;
  await auth.ready();
  assert.equal(asked.length, 1);
  now += 2;
  answer = async () => {
    throw new Error("offline");
  };
  await auth.ready();
  assert.equal(asked.length, 2);
  assert.deepEqual(auth.current(), AUTH);
  answer = async () => new Response("no", { status: 401 });
  await auth.ready();
  assert.equal(auth.current(), null);
});

test("only a fresh sign-in for the requested harness avoids a lookup", async () => {
  let now = 1_000;
  let calls = 0;
  const codex = { env: {}, config: {}, chatgpt: null };
  const auth = new GatewayAuth(new URL("https://gw.example.com/"), "bk1.token", async () => {
    calls++;
    return Response.json({ ...AUTH, codex: calls === 1 ? null : codex });
  }, () => now);
  await auth.ready();
  await auth.ready("claude");
  assert.equal(calls, 1);
  await Promise.all([auth.ready("codex"), auth.ready("codex")]);
  assert.equal(calls, 2);
  assert.deepEqual(auth.current()?.codex, codex);
  now += FRESH_MS - 1;
  await auth.ready("codex");
  assert.equal(calls, 2);
  now++;
  await auth.ready("codex");
  assert.equal(calls, 3);
});

test("asks again at once when the token was replaced while the gateway refused the old one", async () => {
  let token = "expired";
  const asked: string[] = [];
  const auth = new GatewayAuth(new URL("https://gw.example.com/"), () => token, async (_url, init) => {
    const authorization = new Headers(init.headers).get("authorization")!;
    asked.push(authorization);
    if (authorization === "Bearer fresh") return Response.json(AUTH);
    token = "fresh";
    return new Response("no", { status: 401 });
  });
  await auth.ready();
  assert.deepEqual(asked, ["Bearer expired", "Bearer fresh"]);
  assert.deepEqual(auth.current(), AUTH);
});
