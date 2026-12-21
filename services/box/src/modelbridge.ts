import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer as httpServer, request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as httpsServer, request as httpsRequest } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { promisify } from "node:util";
import type { MachineAuth, RuntimeScope } from "../../gateway/src/modelauth.ts";
import type { BoxConfig } from "./config.ts";

type Scope = RuntimeScope | "legacy";
type Credential = (scope: Scope) => Promise<string | null>;
type Target = { url: URL; scope: Scope };

const LEGACY_PATH = /^\/v1\/(?:status|operations|(?:tickets|grants)\/[tg]_[A-Za-z0-9_-]+|grants(?:\/current(?:\/end)?)?|github\/(?:installation-token|setup-token|deploy-secrets|preview-boot))$/;

function endToEnd(headers: IncomingHttpHeaders): IncomingHttpHeaders {
  const out = { ...headers };
  for (const name of ["host", "connection", "keep-alive", "proxy-connection", "proxy-authorization", "transfer-encoding", "te", "trailer", "upgrade", "cookie", "set-cookie", "authorization", "x-api-key", "forwarded", "x-forwarded-host", "x-forwarded-proto", "x-bucky-credentials"]) delete out[name];
  return out;
}

// Codex requires HTTPS even on loopback. Only the public certificate goes to disk.
async function loopbackCertificate(path: string) {
  const { stdout: key } = await promisify(execFile)("openssl", [
    "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "365",
    "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1", "-addext", "basicConstraints=critical,CA:FALSE",
    "-keyout", "-", "-out", path,
  ], { timeout: 5000 });
  return { key, cert: readFileSync(path) };
}

function validPath(path: string): boolean {
  return path.startsWith("/") && !/\/\/|[\\#]|(?:^|\/)\.{1,2}(?:\/|$)|%(?:2e|2f|5c|25|00)/i.test(path.split("?")[0]);
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return "127.0.0.1:" + (server.address() as AddressInfo).port;
}

function send(url: URL) {
  return url.protocol === "https:" ? httpsRequest : httpRequest;
}

// Codex replaces the configured host with this discovery value, keeping the original path.
async function workspace(incoming: IncomingMessage, res: ServerResponse, origin: string) {
  try {
    if (incoming.headers["content-encoding"] && incoming.headers["content-encoding"] !== "identity") throw new Error();
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of incoming) {
      size += chunk.length;
      if (size > 2 * 1024 * 1024) throw new Error();
      chunks.push(chunk);
    }
    const data = JSON.parse(Buffer.concat(chunks).toString(), (name, value) => {
      if (name !== "workspace_backend_origin" || value == null) return value;
      if (value !== "https://chatgpt.com" && value !== "https://chatgpt.com/") throw new Error();
      return origin;
    });
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(data));
  } catch {
    incoming.destroy();
    res.writeHead(502, { "x-bucky-error": "unsupported_workspace_routing" }).end();
  }
}

async function forward(req: IncomingMessage, res: ServerResponse, target: Target, credential: Credential) {
  const token = await credential(target.scope).catch(() => null);
  if (res.destroyed) return;
  if (!token) return res.writeHead(503).end();
  const discovery = req.method === "GET" && target.url.pathname === "/model/chatgpt/backend-api/wham/accounts/check";
  const headers = endToEnd(req.headers);
  if (discovery) headers["accept-encoding"] = "identity";
  headers.authorization = "Bearer " + token;
  const upstream = send(target.url)(target.url, { method: req.method, headers }, incoming => {
    const status = incoming.statusCode ?? 502;
    if (discovery && status === 200) return void workspace(incoming, res, "https://" + req.headers.host);
    if (status >= 300 && status < 400 && status !== 304) {
      incoming.resume();
      return res.writeHead(502).end();
    }
    res.writeHead(status, endToEnd(incoming.headers));
    incoming.on("error", () => res.destroy());
    incoming.pipe(res);
  });
  upstream.on("error", () => {
    if (!res.headersSent) res.writeHead(502).end();
    else res.destroy();
  });
  res.on("close", () => upstream.destroy());
  req.pipe(upstream);
}

async function upgrade(req: IncomingMessage, downstream: Duplex, head: Buffer, target: Target, credential: Credential) {
  const fail = (status: number) => downstream.end("HTTP/1.1 " + status + " Request failed\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
  const token = await credential(target.scope).catch(() => null);
  if (downstream.destroyed) return;
  if (!token) return fail(503);
  const request = send(target.url)(target.url, {
    headers: { ...endToEnd(req.headers), authorization: "Bearer " + token, connection: "Upgrade", upgrade: "websocket" },
  });
  request.on("response", res => {
    res.resume();
    fail(res.statusCode && res.statusCode >= 400 ? res.statusCode : 502);
  });
  request.on("error", () => fail(502));
  downstream.once("close", () => request.destroy());
  request.on("upgrade", (res, socket, pending) => {
    if (downstream.destroyed || res.statusCode !== 101 || res.headers.upgrade?.toLowerCase() !== "websocket") {
      socket.destroy();
      return fail(502);
    }
    downstream.on("close", () => socket.destroy());
    socket.on("error", () => downstream.destroy());
    socket.on("close", () => downstream.destroy());
    const headers = ["HTTP/1.1 101 Switching Protocols", "Connection: Upgrade", "Upgrade: websocket"];
    for (const [name, value] of Object.entries(endToEnd(res.headers))) {
      if (value !== undefined) headers.push(name + ": " + value);
    }
    downstream.write(headers.join("\r\n") + "\r\n\r\n");
    if (pending.length) downstream.write(pending);
    if (head.length) socket.write(head);
    downstream.pipe(socket).pipe(downstream);
  });
  request.end();
}

// The placeholder only lets Codex identify the selected account. It never contains a usable bearer.
function localLogin(login: NonNullable<NonNullable<MachineAuth["codex"]>["chatgpt"]>) {
  const at = Math.floor(Date.now() / 1000);
  const claims = { iss: "https://auth.openai.com", aud: ["https://api.openai.com/v1"], sub: "bucky", iat: at, nbf: at, exp: at + 365 * 86400,
    "https://api.openai.com/auth": { chatgpt_account_id: login.accountId, ...(login.planType ? { chatgpt_plan_type: login.planType } : {}) } };
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return part({ alg: "none", typ: "JWT" }) + "." + part(claims) + ".bucky";
}

export async function modelBridge(gateway: URL, credential: Credential, services?: Pick<BoxConfig, "tools" | "telemetry">) {
  const dir = mkdtempSync(join(tmpdir(), "box-model-"));
  const cert = join(dir, "localhost.pem");
  const mount = "/" + randomBytes(24).toString("hex");
  const token = "local-" + randomBytes(32).toString("hex");
  const sockets = new Set<Duplex>();
  let models: Server | undefined;
  const close = () => {
    models?.close();
    models?.closeAllConnections();
    local.close();
    local.closeAllConnections();
    for (const socket of sockets) socket.destroy();
    rmSync(dir, { recursive: true, force: true });
  };
  let localHost = "";
  let modelHost = "";
  const modelTarget = (req: IncomingMessage): Target | null => {
    if (req.headers.host !== modelHost || req.headers.origin !== undefined || !req.url?.startsWith(mount + "/")) return null;
    const path = req.url.slice(mount.length);
    if (!validPath(path) || !/^\/(?:anthropic|openai|chatgpt\/backend-api)\//.test(path)) return null;
    return { url: new URL("/model" + path, gateway), scope: path.startsWith("/anthropic/") ? "anthropic" : "openai" };
  };
  const local = httpServer((req, res) => {
    const path = req.url ?? "";
    if (req.headers.host !== localHost || req.headers.origin !== undefined || req.headers.authorization !== "Bearer " + token) return res.writeHead(403).end();
    if (!validPath(path)) return res.writeHead(404).end();
    const handle = (url: URL, scope: Scope) => forward(req, res, { url, scope }, credential).catch(() => res.destroy());
    if (path === "/mcp" && services) return void handle(services.tools, "tools");
    if (path === "/otlp/v1/logs" && services && req.method === "POST") return void handle(services.telemetry, "logs");
    if (path === "/v1/sprites/url-auth" && req.method === "POST") return void handle(new URL(path, gateway), "preview");
    if (/^\/(?:git\/|github\/api\/repos\/|github\/auto-merge$)/.test(path)) return void handle(new URL(path, gateway), "git");
    if (LEGACY_PATH.test(path)) return void handle(new URL(path, gateway), "legacy");
    return res.writeHead(404).end();
  });
  try {
    models = httpsServer(await loopbackCertificate(cert), (req, res) => {
      const target = modelTarget(req);
      if (!target) return res.writeHead(req.url?.startsWith(mount + "/") && req.headers.host === modelHost && !req.headers.origin ? 404 : 403).end();
      void forward(req, res, target, credential).catch(() => res.destroy());
    });
    models.on("upgrade", (req, socket, head) => {
      const target = modelTarget(req);
      if (!target || req.method !== "GET" || req.headers.upgrade?.toLowerCase() !== "websocket") return socket.destroy();
      sockets.add(socket);
      socket.on("error", () => socket.destroy());
      socket.on("close", () => sockets.delete(socket));
      void upgrade(req, socket, head, target, credential).catch(() => socket.destroy());
    });
    modelHost = await listen(models);
    localHost = await listen(local);
  } catch (error) {
    close();
    throw error;
  }
  const base = "https://" + modelHost + mount;
  const origin = "http://" + localHost;
  const client = {
    botToken: token, gateway: new URL(origin), tools: new URL("/mcp", origin), telemetry: new URL("/otlp/v1/logs", origin),
  };
  return {
    client, close,
    forMachine(machine: MachineAuth): MachineAuth {
      const { claude, codex } = machine;
      if (claude) {
        const env = claude.env;
        env.ANTHROPIC_BASE_URL = base + "/anthropic";
        env.NODE_EXTRA_CA_CERTS = cert;
        if (env.CLAUDE_CODE_OAUTH_TOKEN) env.CLAUDE_CODE_OAUTH_TOKEN = "sk-ant-oat01-bucky-local";
        if (env.ANTHROPIC_API_KEY) env.ANTHROPIC_API_KEY = "sk-ant-api03-bucky-local";
        delete env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC;
      }
      if (codex) {
        codex.env.CODEX_CA_CERTIFICATE = cert;
        if (codex.chatgpt) {
          codex.config.chatgpt_base_url = JSON.stringify(base + "/chatgpt/backend-api/");
          codex.config.openai_base_url = JSON.stringify(base + "/chatgpt/backend-api/codex");
          codex.chatgpt.accessToken = localLogin(codex.chatgpt);
        } else if (codex.env.BUCKY_OPENAI_KEY) {
          codex.config["model_providers.bucky.base_url"] = JSON.stringify(base + "/openai/v1");
          codex.env.BUCKY_OPENAI_KEY = "sk-bucky-local";
        }
      }
      const git = {
        GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "url." + origin + "/git/.insteadOf", GIT_CONFIG_VALUE_0: "bucky://github.com/",
        GIT_CONFIG_KEY_1: "http." + origin + "/git/.extraHeader", GIT_CONFIG_VALUE_1: "Authorization: Bearer " + token,
      };
      return { claude, codex, git };
    },
  };
}
