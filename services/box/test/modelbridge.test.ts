import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { request } from "node:https";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { promisify } from "node:util";
import { WebSocket, WebSocketServer } from "ws";
import type { BoxConfig } from "../src/config.ts";
import { GatewayAuth } from "../src/machineauth.ts";

test("native CLI requests use a private HTTPS endpoint and this Box's identity only on model routes", async t => {
  const calls: { url: string; auth?: string; key?: string | string[]; body: string }[] = [];
  const gateway = createServer(async (req, res) => {
    if (req.url === "/v1/machine/auth") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        claude: { env: { CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-bucky-test-token", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" } },
        codex: { env: {}, chatgpt: { accountId: "acct" }, config: { openai_base_url: '"https://gateway.example/model/chatgpt/backend-api/codex"' } },
        git: {},
      }));
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk.toString();
    calls.push({ url: req.url!, auth: req.headers.authorization, key: req.headers["x-api-key"], body });
    if (req.url?.endsWith("redirect")) return res.writeHead(302, { location: "/v1/private" }).end();
    res.writeHead(200, { "content-type": "text/event-stream", "set-cookie": "never=forward" });
    res.write("data: native\n\n");
    res.end("data: done\n\n");
  });
  await new Promise<void>(resolve => gateway.listen(0, "127.0.0.1", resolve));
  t.after(() => { gateway.close(); });
  const origin = new URL("http://127.0.0.1:" + (gateway.address() as AddressInfo).port);
  const auth = await GatewayAuth.start(origin, "sg_test-token");
  t.after(() => auth.close());
  await auth.ready();
  const { claude, codex } = auth.current()!;
  const url = new URL(JSON.parse(codex!.config.chatgpt_base_url));
  assert.equal(url.protocol, "https:");
  assert.equal(url.hostname, "127.0.0.1");
  assert.equal(codex!.config.openai_base_url, JSON.stringify(url.href + "codex"));
  assert.equal(claude!.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, undefined);
  assert.doesNotMatch(JSON.stringify(claude), /test-token/);
  const cert = codex!.env.CODEX_CA_CERTIFICATE;
  assert.equal(claude!.env.NODE_EXTRA_CA_CERTS, cert);
  const ca = readFileSync(cert);
  assert.doesNotMatch(ca.toString(), /PRIVATE KEY/);
  const post = (path: string, headers: Record<string, string> = {}) => new Promise<number>((resolve, reject) => {
    const client = request(url.origin, { ca, path, method: "POST", headers }, async res => {
      let body = "";
      for await (const chunk of res) body += chunk.toString();
      if (res.statusCode === 200 && (body !== "data: native\n\ndata: done\n\n" || res.headers["set-cookie"])) return reject(new Error("invalid response"));
      resolve(res.statusCode!);
    });
    client.on("error", reject);
    client.end('{"method":"tools/list"}');
  });
  const apps = url.pathname + "ps/mcp?client=cli";
  const anthropic = new URL(claude!.env.ANTHROPIC_BASE_URL).pathname;
  assert.equal(await post(apps), 200);
  assert.equal(await post(anthropic + "/v1/messages", { authorization: "Bearer wrong", "x-api-key": "wrong" }), 200);
  assert.equal(await post(anthropic + "/v1/redirect"), 502);
  assert.equal(await post("/chatgpt/backend-api/ps/mcp"), 403);
  assert.equal(await post(apps, { origin: "https://web.example" }), 403);
  assert.equal(await post(apps, { host: "127.0.0.1:1" }), 403);
  assert.equal(await post(anthropic + "/../../v1/machine/auth"), 404);
  assert.equal(await post(anthropic + "/%2e%2e/%2e%2e/v1/machine/auth"), 404);
  assert.deepEqual(calls, ["/model/chatgpt/backend-api/ps/mcp?client=cli", "/model/anthropic/v1/messages", "/model/anthropic/v1/redirect"]
    .map(url => ({ url, auth: "Bearer sg_test-token", key: undefined, body: '{"method":"tools/list"}' })));
  auth.close();
  assert.equal(existsSync(cert), false);
});

test("an open CLI renews its credentials once for concurrent Git, MCP, logs and WebSocket traffic", async t => {
  let count = 0;
  const calls: string[] = [];
  const gateway = createServer((req, res) => {
    if (req.url === "/v1/machine/auth") {
      assert.equal(req.headers.authorization, "Bearer bk1.test");
      assert.equal(req.headers["x-bucky-credentials"], "scoped");
      count++;
      return res.end(JSON.stringify({
        codex: { env: {}, chatgpt: { accountId: "acct", accessToken: "remote-login" }, config: {} },
        git: {}, leases: { git: "git-" + count, logs: "logs-" + count, tools: "tools-" + count, openai: "openai-" + count,
          expiresAt: Date.now() + (count === 1 ? 10_000 : 300_000) },
      }));
    }
    calls.push(req.url + " " + req.headers.authorization);
    if (req.url?.startsWith("/git/")) {
      return res.writeHead(200, { "content-type": "application/x-git-upload-pack-advertisement" }).end("001e# service=git-upload-pack\n00000000");
    }
    if (req.url === "/tools") assert.equal(req.headers["x-session"], "current");
    if (req.url?.includes("accounts/check")) {
      assert.equal(req.headers["accept-encoding"], "identity");
      return res.end(JSON.stringify({ account: { workspace_backend_origin: req.url.endsWith("?bad") ? "https://bad.example" : "https://chatgpt.com", account_routing_override: "us" } }));
    }
    res.end("ok");
  });
  const sockets = new WebSocketServer({ server: gateway });
  sockets.on("connection", (socket, req) => {
    calls.push(req.url + " " + req.headers.authorization);
    socket.on("message", value => socket.send("seen " + value));
  });
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  t.after(() => { sockets.close(); gateway.closeAllConnections(); gateway.close(); });
  const origin = new URL("http://127.0.0.1:" + (gateway.address() as AddressInfo).port);
  const auth = await GatewayAuth.start(origin, "bk1.test", { tools: new URL("/tools", origin), telemetry: new URL("/logs", origin) });
  t.after(() => auth.close());
  await auth.ready();
  const { codex, git } = auth.current()!;
  const client = auth.client({} as BoxConfig);
  assert.doesNotMatch(JSON.stringify(auth.current()), /bk1\.test|remote-login|openai-1|git-1/);
  const headers = { authorization: "Bearer " + client.botToken, "x-session": "current" };
  assert.equal((await fetch(client.tools)).status, 403);
  assert.equal((await fetch(new URL("/v1/machine/auth", client.gateway), { headers })).status, 404);
  assert.equal((await fetch(new URL("/v1/sprites/token", client.gateway), { headers })).status, 404);
  assert.equal((await fetch(client.tools, { headers: { ...headers, origin: "https://bad.example" } })).status, 403);
  const base = new URL(JSON.parse(codex!.config.chatgpt_base_url));
  const ca = readFileSync(codex!.env.CODEX_CA_CERTIFICATE);
  const ws = new WebSocket(base.href.replace("https:", "wss:") + "codex/responses", { ca });
  const run = (...args: string[]) => promisify(execFile)("git", ["ls-remote", ...args], {
    env: { ...git, PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" }, timeout: 5000,
  });
  const [tools, logs] = await Promise.all([fetch(client.tools, { headers }), fetch(client.telemetry, { method: "POST", headers }),
    once(ws, "open"), run("bucky://github.com/owner/project.git")]);
  assert.equal(await tools.text(), "ok");
  assert.equal(await logs.text(), "ok");
  assert.equal((await run("--get-url", "https://github.com/git/git.git")).stdout.trim(), "https://github.com/git/git.git");
  ws.send("prompt");
  assert.equal(String((await once(ws, "message"))[0]), "seen prompt");
  ws.close();
  await once(ws, "close");
  assert.equal(count, 2);
  assert.deepEqual(calls.sort(), ["/git/owner/project.git/info/refs?service=git-upload-pack Bearer git-2", "/logs Bearer logs-2",
    "/model/chatgpt/backend-api/codex/responses Bearer openai-2", "/tools Bearer tools-2"]);
  const discovery = (query: string) => new Promise<{ status: number; body: string }>((resolve, reject) => {
    request(base.href + "wham/accounts/check" + query, { ca }, async res => {
      let body = "";
      for await (const chunk of res) body += chunk;
      resolve({ status: res.statusCode!, body });
    }).on("error", reject).end();
  });
  const data = await discovery("");
  assert.deepEqual(JSON.parse(data.body).account, { workspace_backend_origin: base.origin, account_routing_override: "us" });
  assert.equal((await discovery("?bad")).status, 502);
  assert.equal(count, 2);
});
