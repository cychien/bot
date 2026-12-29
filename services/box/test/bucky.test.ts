import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { BuckyAnswer, BuckyCall } from "../../chat/src/wire.ts";
import { openReplyFile, turnContent } from "../src/attachments.ts";
import { changeUrl, forward } from "../src/bucky.ts";
import type { BoxConfig } from "../src/config.ts";
import { codexArgs } from "../src/harness/codex.ts";
import { buckyAnswer } from "../src/mcp.ts";
import { OwnerTools } from "../src/owner.ts";

const S = "0d7f3a52-6a8e-4c0b-9b0e-2f5d1c3e4a6b";
const DESK = new URL("wss://chat.example.workers.dev/v1/box/connect");
const CALL: BuckyCall = { id: "7", turn: "c:turn-1", tool: "change_setting", args: { change: { op: "remove", kind: "skill", key: "old", ifVersion: 1 } } };

function respond(status: number, body: unknown, seen: { url: string; init: RequestInit }[] = []): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(url), init: init! });
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  }) as typeof fetch;
}

test("forwards a call to the bot's Desk with its token, and returns the Desk's answer", async () => {
  const seen: { url: string; init: RequestInit }[] = [];
  const answer = await forward(DESK, "bot-1", CALL, respond(200, { ok: false, text: "There is no skill named old." }, seen));
  assert.deepEqual(answer, { ok: false, text: "There is no skill named old." });
  assert.equal(changeUrl(DESK).href, "https://chat.example.workers.dev/v1/box/change");
  assert.equal(seen[0]!.url, "https://chat.example.workers.dev/v1/box/change");
  assert.equal(seen[0]!.init.method, "POST");
  assert.deepEqual(seen[0]!.init.headers, { authorization: "Bearer bot-1", "content-type": "application/json" });
  assert.deepEqual(JSON.parse(String(seen[0]!.init.body)), CALL);
  assert.equal(changeUrl(new URL("ws://127.0.0.1:8799/v1/box/connect")).href, "http://127.0.0.1:8799/v1/box/change");
});

test("requires version checks for task changes while allowing a deliberate create", async () => {
  const sent: { url: string; init: RequestInit }[] = [];
  const send = (change: object) => forward(DESK, "bot-1", { ...CALL, args: { change } }, respond(200, { ok: true, text: "Done" }, sent));
  for (const kind of ["skill", "memory", "automation"]) {
    const item = { kind, key: "morning", body: {} };
    assert.match((await send({ op: "put", item })).text, /list_settings/);
    assert.match((await send({ op: "remove", kind, key: item.key })).text, /list_settings/);
    assert.equal((await send({ op: "put", item, ifVersion: null })).ok, true);
  }
  assert.equal(sent.length, 3);
});

test("tells the model nothing changed when the Desk cannot be reached or answers wrong", async () => {
  const refused = "so nothing changed. Tell the owner, and try again later.";
  assert.deepEqual(await forward(DESK, "bot-1", CALL, respond(502, "")), { ok: false, text: `Bucky could not be reached (HTTP 502), ${refused}` });
  assert.deepEqual(await forward(DESK, "bot-1", CALL, respond(200, { done: true })), { ok: false, text: `Bucky could not be reached (an answer it could not read), ${refused}` });
  const down = (async () => {
    throw new TypeError("fetch failed");
  }) as typeof fetch;
  assert.deepEqual(await forward(DESK, "bot-1", CALL, down), { ok: false, text: `Bucky could not be reached (no connection), ${refused}` });
});

test("conversation files use the original bytes, keep same-name account uploads distinct, and never overwrite workspace edits", async t => {
  const root = mkdtempSync(join(tmpdir(), "box-history-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = { project: { dir: root, name: "brew" }, desk: DESK, botToken: "bot-1" };
  const refs = ["1", "2"].map(n => ({
    key: `files/aaaaaaaaaaaaaaaa/brew/${n.repeat(36)}/same.txt`, name: "same.txt", mime: "text/plain", size: 1,
  }));
  const download: typeof fetch = async (url, init) => {
    assert.equal(init?.redirect, "error");
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer bot-1");
    return new Response(decodeURIComponent(String(url)).includes(refs[0]!.key) ? "A" : "B");
  };
  await turnContent(config, "", refs, download);
  const original = refs.map(r => join(root, "attachments", r.key.split("/").at(-2)!, r.name));
  assert.deepEqual(original.map(p => readFileSync(p, "utf8")), ["A", "B"]);
  writeFileSync(original[0]!, "changed");
  const open: BuckyCall = { ...CALL, tool: "read_conversation", args: { file: "123.1" } };
  const answer = await forward(DESK, "bot-1", open, respond(200, { ok: true, text: "", attachment: refs[0] }));
  const restored = await openReplyFile(config, answer, download);
  assert.equal(restored.ok, true);
  assert.equal(readFileSync(JSON.parse(restored.text).path, "utf8"), "A");
  assert.equal(readFileSync(original[0]!, "utf8"), "changed");
  assert.equal(restored.text.includes("files/"), false);
  assert.equal((await openReplyFile(config, answer, respond(200, "corrupt"))).ok, false);
  assert.equal((await openReplyFile(config, { ...answer, attachment: { ...refs[0]!, name: "../bad" } }, download)).ok, false);
  const redirected = mkdtempSync(join(root, "linked-"));
  symlinkSync(root, join(redirected, "attachments"));
  assert.equal((await openReplyFile({ ...config, project: { dir: redirected, name: "brew" } }, answer, download)).ok, false);
});

test("lists bucky's tools and relays a call with the session's running turn", async () => {
  const sent: BuckyCall[] = [];
  const send = async (call: BuckyCall): Promise<BuckyAnswer> => {
    sent.push(call);
    return call.tool === "undo_change" ? { ok: false, text: "Only the latest version of this setting can be undone." } : { ok: true, text: "Done: Removed skill old (change 4)." };
  };
  const turnOf = (session: string) => (session === S ? "c:turn-1" : null);
  const ask = (message: object) => buckyAnswer(message, S, turnOf, send);

  const hello = (await ask({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } })) as { result: { serverInfo: object } };
  assert.deepEqual(hello.result.serverInfo, { name: "bucky", version: "1" });
  const listed = (await ask({ jsonrpc: "2.0", id: 2, method: "tools/list" })) as { result: { tools: { name: string; description: string; inputSchema: object }[] } };
  assert.match(JSON.stringify(listed.result.tools.find((t) => t.name === "list_settings")?.inputSchema), /"memory"/);
  assert.match(JSON.stringify(listed.result.tools.find((t) => t.name === "list_settings")?.inputSchema), /"focus"/);
  assert.match(JSON.stringify(listed.result.tools.find((t) => t.name === "change_setting")?.inputSchema), /"required":\["kind","key","body"\]/);
  assert.match(listed.result.tools.find((t) => t.name === "change_setting")!.description, /kind 'memory'/);
  assert.deepEqual(listed.result.tools.map(t => t.name), ["read_conversation", "search_context", "list_settings", "change_setting", "finish_silently", "execute"]);

  assert.deepEqual(await ask({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "change_setting", arguments: CALL.args } }), {
    jsonrpc: "2.0",
    id: 7,
    result: { content: [{ type: "text", text: "Done: Removed skill old (change 4)." }] },
  });
  assert.deepEqual(await ask({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "undo_change", arguments: { change: 3 } } }), {
    jsonrpc: "2.0",
    id: 8,
    result: { content: [{ type: "text", text: "Only the latest version of this setting can be undone." }], isError: true },
  });
  assert.deepEqual(await ask({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "delete_setting" } }), {
    jsonrpc: "2.0",
    id: 9,
    result: { content: [{ type: "text", text: "No tool named delete_setting." }], isError: true },
  });
  assert.deepEqual(sent, [CALL, { id: "8", turn: "c:turn-1", tool: "undo_change", args: { change: 3 } }]);
});

test("execute preserves the original session, tool and arguments and takes nothing but a Bucky tool", async () => {
  const sent: BuckyCall[] = [];
  const run = async (args: object) => {
    const message = { id: 7, method: "tools/call", params: { name: "execute", arguments: args } };
    const reply = await buckyAnswer(message, S, () => "c:turn-1", async call => (sent.push(call), { ok: true, text: "OK" }));
    return (reply as { result: { isError?: boolean } }).result.isError;
  };
  const tools = ["request_connector", "call_connector", "storage", "batch_read", "log_activity", "report_condition", "show_card", "update_card", "setup", "undo_change", "change_setting", "finish_silently"];
  for (const tool of tools) {
    const args = { key: "a/b" };
    assert.equal(await run({ tool, args }), undefined);
    assert.deepEqual(sent.at(-1), { id: "7", turn: "c:turn-1", tool, args });
  }
  for (const tool of ["execute", "gmail.gmailSend", "__proto__"]) {
    assert.equal(await run({ tool, args: {} }), true);
  }
  for (const args of [{}, { args: [] }, { args: null }, { args: {}, turn: "other" }]) {
    assert.equal(await run({ tool: "storage", ...args }), true);
  }
  const setup = { id: 8, method: "tools/call", params: { name: "execute", arguments: { tool: "setup", args: {} } } };
  const reply = await buckyAnswer(setup, S, () => null, async () => assert.fail("inactive turn"));
  assert.match(JSON.stringify(reply), /no longer active/);
  assert.equal(sent.length, tools.length);
});

test("binds silent completion to the current session's turn", async () => {
  const sent: BuckyCall[] = [];
  await buckyAnswer({ jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "finish_silently", arguments: {} } },
    S, () => "r:bot:morning:1", async (call) => (sent.push(call), { ok: true, text: "OK" }));
  assert.deepEqual(sent, [{ id: "11", turn: "r:bot:morning:1", tool: "finish_silently", args: {} }]);
});

test("serves bucky beside chat, behind the same secret", async () => {
  const sent: BuckyCall[] = [];
  const tools = new OwnerTools(() => null, () => {}, async (call) => (sent.push(call), { ok: true, text: "[]" }));
  const { url, secret } = await tools.listen();
  try {
    const post = (path: string, auth: string) =>
      fetch(`${url}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${auth}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_settings", arguments: { kind: "automation" } } }),
      });
    assert.equal((await post(`/bucky/${S}`, "x".repeat(secret.length))).status, 401);
    assert.equal((await post("/bucky/x", secret)).status, 401);
    const ok = await post(`/bucky/${S}`, secret);
    assert.equal(((await ok.json()) as { result: { content: { text: string }[] } }).result.content[0]!.text, "[]");
    assert.deepEqual(sent, [{ id: "3", turn: null, tool: "list_settings", args: { kind: "automation" } }]);
  } finally {
    tools.close();
  }
});

test("offers bucky to Codex beside chat", () => {
  const config = { tools: new URL("https://tools.example.workers.dev/mcp"), modelAuth: { kind: "gateway" } } as BoxConfig;
  const args = codexArgs(config, S, null, { url: "http://127.0.0.1:4100", secret: "s3cret" }, mkdtempSync(join(tmpdir(), "box-home-")));
  assert.ok(args.includes('web_search="live"'));
  assert.deepEqual(args.filter((a) => a.startsWith("mcp_servers.bucky")), [
    `mcp_servers.bucky.url="http://127.0.0.1:4100/bucky/${S}"`,
    'mcp_servers.bucky.bearer_token_env_var="BOX_CHAT_SECRET"',
  ]);
  assert.equal(args.join(" ").includes("s3cret"), false);
});
