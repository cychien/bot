import assert from "node:assert/strict";
import { test } from "node:test";
import { OwnerTools, answer } from "../src/owner.ts";

const S = "0d7f3a52-6a8e-4c0b-9b0e-2f5d1c3e4a6b";

function harness(turn: string | null = "turn-1") {
  const frames: object[] = [];
  const turnOf = (session: string) => (session === S ? turn : null);
  return { frames, ask: (message: object) => answer(message, S, turnOf, (f) => frames.push(f)) };
}

test("answers the MCP handshake and lists ask_user and notify_user", () => {
  const { ask } = harness();
  assert.deepEqual(ask({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }), {
    jsonrpc: "2.0",
    id: 1,
    result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "chat", version: "1" } },
  });
  assert.equal(ask({ jsonrpc: "2.0", method: "notifications/initialized" }), null);
  const listed = ask({ jsonrpc: "2.0", id: 2, method: "tools/list" }) as { result: { tools: { name: string }[] } };
  assert.deepEqual(listed.result.tools.map((t) => t.name), ["ask_user", "notify_user"]);
  assert.deepEqual(ask({ jsonrpc: "2.0", id: 3, method: "resources/list" }), { jsonrpc: "2.0", id: 3, error: { code: -32601, message: "No method resources/list." } });
});

test("ask_user sends the question for the session's running turn and tells the bot to end its turn", () => {
  const { frames, ask } = harness();
  const reply = ask({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "ask_user", arguments: { question: " Which market? ", options: ["Taiwan", " ", "Japan"], multiSelect: true } } });
  assert.deepEqual(frames, [{ t: "ask", turn: "turn-1", question: "Which market?", options: ["Taiwan", "Japan"], multi: true }]);
  assert.deepEqual(reply, {
    jsonrpc: "2.0",
    id: 4,
    result: { content: [{ type: "text", text: "The question is on the owner's screen, and their phone was notified. End your turn now; their answer arrives as their next message." }] },
  });
  ask({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "ask_user", arguments: { question: "Go?", options: ["Yes"], multiSelect: true } } });
  assert.deepEqual(frames.at(-1), { t: "ask", turn: "turn-1", question: "Go?", options: ["Yes"], multi: false });
});

test("notify_user sends a note and lets the bot go on; a bad call or no running turn is an error to the bot", () => {
  const { frames, ask } = harness();
  ask({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "notify_user", arguments: { message: "PR #12 is ready." } } });
  assert.deepEqual(frames, [{ t: "notify", turn: "turn-1", text: "PR #12 is ready." }]);
  const call = (name: string, args: object) => (ask({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: args } }) as { result: { isError?: boolean; content: { text: string }[] } }).result;
  assert.deepEqual(call("ask_user", { question: "" }), { content: [{ type: "text", text: "ask_user needs a question." }], isError: true });
  assert.equal(call("ask_user", { question: "Pick", options: ["1", "2", "3", "4", "5", "6", "7", "8", "9"] }).isError, true);
  assert.equal(call("notify_user", {}).isError, true);
  assert.equal(call("nope", {}).isError, true);
  assert.equal(frames.length, 1);
  const idle = harness(null);
  const result = (idle.ask({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "notify_user", arguments: { message: "hi" } } }) as { result: { isError: boolean } }).result;
  assert.equal(result.isError, true);
  assert.deepEqual(idle.frames, []);
});

test("the server answers only a session path with the secret, on localhost", async () => {
  const frames: object[] = [];
  const tools = new OwnerTools((session) => (session === S ? "turn-1" : null), (f) => frames.push(f));
  const { url, secret } = await tools.listen();
  try {
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
    const post = (path: string, auth: string | null, body: object | string) =>
      fetch(`${url}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(auth ? { authorization: `Bearer ${auth}` } : {}) },
        body: typeof body === "string" ? body : JSON.stringify(body),
      });
    const call = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "notify_user", arguments: { message: "Look" } } };
    assert.equal((await post(`/mcp/${S}`, null, call)).status, 401);
    assert.equal((await post(`/mcp/${S}`, "x".repeat(secret.length), call)).status, 401);
    assert.equal((await post("/mcp/not-a-session", secret, call)).status, 401);
    assert.equal((await post(`/mcp/${S}`, secret, "{")).status, 400);
    assert.equal((await post(`/mcp/${S}`, secret, { jsonrpc: "2.0", method: "notifications/initialized" })).status, 202);
    const ok = await post(`/mcp/${S}`, secret, call);
    assert.equal(ok.status, 200);
    assert.equal(((await ok.json()) as { result: { content: { text: string }[] } }).result.content[0]!.text, "The owner's phone was notified. Keep working.");
    assert.deepEqual(frames, [{ t: "notify", turn: "turn-1", text: "Look" }]);
  } finally {
    tools.close();
  }
});
