import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer as httpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as httpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { SessionId } from "../../chat/src/wire.ts";
import type { MachineAuth } from "../../gateway/src/modelauth.ts";
import type { BoxConfig } from "./config.ts";
import { type Answer, Lookups } from "./lookups.ts";
import { ModelSockets } from "./modelsockets.ts";
import { type ModelWatch, Unreached, through, unreached } from "./outage.ts";
import { type Credential, type Scope, type Target, Upstream, endToEnd, identity } from "./upstream.ts";

const KEY_PATH = /^\/v1\/machine\/keys\/[a-z][a-z0-9-]{0,39}$/;
const LEGACY_PATH = /^\/v1\/(?:status|operations|(?:tickets|grants)\/[tg]_[A-Za-z0-9_-]+|grants(?:\/current(?:\/end)?)?|github\/(?:installation-token|setup-token|deploy-secrets|preview-boot))$/;

// Codex requires HTTPS even on loopback.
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

const ACCOUNTS = "/model/chatgpt/backend-api/wham/accounts/check";
const LOOKUPS = new Set([ACCOUNTS, "/model/chatgpt/backend-api/codex/models", "/model/chatgpt/backend-api/ps/plugins/suggested/codex"]);
const LOOKUP_LIMIT = 2 * 1024 * 1024;
const LOOKUP_WAIT_MS = 15_000;
/** What the tools say of themselves to every session alike. Their service keeps no connection. */
const INTRODUCTIONS = new Set(["initialize", "tools/list"]);
/** Longer than any request for an introduction. */
const CONNECT_LIMIT = 16 * 1024;
/** What a harness asks for again by itself when nothing got through, so the box may too. */
const INFERENCE = /^\/model\/(?:anthropic\/v1\/messages|(?:openai\/v1|chatgpt\/backend-api\/codex)\/responses(?:\/compact)?)$/;

async function whole(incoming: IncomingMessage, limit = LOOKUP_LIMIT): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of incoming) {
    size += chunk.length;
    if (size > limit) throw new Error("The answer is too long");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** Codex replaces the configured host with this discovery value, keeping the original path. */
function rehosted(accounts: Buffer, origin: string): Answer {
  try {
    const data = JSON.parse(accounts.toString(), (name, value) => {
      if (name !== "workspace_backend_origin" || value == null) return value;
      if (value !== "NO_CONSTRAINT" && value !== "https://chatgpt.com" && value !== "https://chatgpt.com/") throw new Error();
      return origin;
    });
    return { status: 200, headers: { "content-type": "application/json", "cache-control": "no-store" }, body: Buffer.from(JSON.stringify(data)) };
  } catch {
    return { status: 502, headers: { "x-bucky-error": "unsupported_workspace_routing" }, body: Buffer.alloc(0) };
  }
}

async function lookUp(req: IncomingMessage, target: Target, credential: Credential, gateway: Upstream, sent?: Buffer): Promise<Answer> {
  const token = await credential(target.scope).catch(() => null);
  if (!token) return { status: 503, headers: {}, body: Buffer.alloc(0) };
  const accounts = target.url.pathname === ACCOUNTS;
  const headers = { ...endToEnd(req.headers), ...(accounts || sent ? { "accept-encoding": "identity" } : {}), authorization: "Bearer " + token };
  const incoming = await new Promise<IncomingMessage>((resolve, reject) => {
    gateway.request(target.url, { method: req.method, headers, signal: AbortSignal.timeout(LOOKUP_WAIT_MS) }, resolve).on("error", reject).end(sent);
  });
  const status = incoming.statusCode ?? 502;
  const body = await whole(incoming);
  if (accounts && status === 200) return rehosted(body, "https://" + req.headers.host);
  if (status >= 300 && status < 400 && status !== 304) return { status: 502, headers: {}, body: Buffer.alloc(0) };
  return { status, headers: endToEnd(incoming.headers), body };
}

/** A JSON-RPC message, or nothing of one. */
function rpc(body: Buffer): { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown; result?: unknown } {
  try {
    return Object(JSON.parse(body.toString()));
  } catch {
    return {};
  }
}

/** A harness connects to the tools in three round trips before its first turn, so the box answers those it can. */
async function toTools(req: IncomingMessage, res: ServerResponse, target: Target, credential: Credential, gateway: Upstream, introductions: Lookups) {
  if (req.method !== "POST" || !(Number(req.headers["content-length"]) <= CONNECT_LIMIT)) return forward(req, res, target, credential, gateway);
  const sent = await whole(req);
  const { id, method, params } = rpc(sent);
  if (method === "notifications/initialized") return res.writeHead(202).end();
  if (id === undefined || !INTRODUCTIONS.has(String(method))) return forward(req, res, target, credential, gateway, sent);
  const { status, headers, body } = await introductions.get(JSON.stringify([method, params]), req.socket, () => lookUp(req, target, credential, gateway, sent));
  const answer = rpc(body);
  if (!answer.jsonrpc) return res.writeHead(status, headers).end(body);
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ ...answer, id }));
}

function relay(res: ServerResponse, incoming: IncomingMessage) {
  const status = incoming.statusCode ?? 502;
  if (status >= 300 && status < 400 && status !== 304) {
    incoming.resume();
    return res.writeHead(502).end();
  }
  res.writeHead(status, endToEnd(incoming.headers));
  incoming.on("error", () => res.destroy());
  incoming.pipe(res);
}

async function toModel(req: IncomingMessage, res: ServerResponse, target: Target, session: SessionId, credential: Credential, gateway: Upstream, watch: ModelWatch) {
  const sent = await whole(req, Infinity);
  const gone = new AbortController();
  res.on("close", () => gone.abort());
  const ask = async () => {
    const token = await credential(target.scope);
    if (!token) return null;
    const headers = { ...endToEnd(req.headers), authorization: "Bearer " + token };
    const incoming = await new Promise<IncomingMessage>((resolve, reject) => {
      gateway.request(target.url, { method: req.method, headers, signal: gone.signal }, resolve)
        .on("error", (error) => reject(error instanceof Unreached ? error : new Unreached(error.message))).end(sent);
    });
    if (!unreached(incoming.statusCode)) return incoming;
    incoming.resume();
    throw new Unreached(`The model could not be reached (${incoming.statusCode})`);
  };
  const incoming = await through(ask, gone.signal, (since) => watch.unanswered(session, "unreachable", since)).catch(() => null);
  if (res.destroyed) return;
  if (!incoming) return res.writeHead(503).end();
  const status = incoming.statusCode!;
  if (status === 429 || status >= 500) watch.unanswered(session, "busy");
  else watch.answered(session);
  relay(res, incoming);
}

async function forward(req: IncomingMessage, res: ServerResponse, target: Target, credential: Credential, gateway: Upstream, sent?: Buffer) {
  const token = await credential(target.scope).catch(() => null);
  if (res.destroyed) return;
  if (!token) return res.writeHead(503).end();
  const headers = endToEnd(req.headers);
  headers.authorization = "Bearer " + token;
  const upstream = gateway.request(target.url, { method: req.method, headers }, incoming => relay(res, incoming));
  upstream.on("error", () => {
    if (!res.headersSent) res.writeHead(502).end();
    else res.destroy();
  });
  res.on("close", () => upstream.destroy());
  if (sent) upstream.end(sent);
  else req.pipe(upstream);
}

function codexAccountPlaceholderJwt(login: NonNullable<NonNullable<MachineAuth["codex"]>["chatgpt"]>) {
  const at = Math.floor(Date.now() / 1000);
  const claims = { iss: "https://auth.openai.com", aud: ["https://api.openai.com/v1"], sub: "bucky", iat: at, nbf: at, exp: at + 365 * 86400,
    "https://api.openai.com/auth": { chatgpt_account_id: login.accountId, ...(login.planType ? { chatgpt_plan_type: login.planType } : {}) } };
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return part({ alg: "none", typ: "JWT" }) + "." + part(claims) + ".bucky";
}

export async function modelBridge(gateway: URL, credential: Credential, watch: () => ModelWatch, services?: Pick<BoxConfig, "tools" | "telemetry">) {
  const dir = mkdtempSync(join(tmpdir(), "box-model-"));
  const cert = join(dir, "localhost.pem");
  const mount = "/" + randomBytes(24).toString("hex");
  const token = "local-" + randomBytes(32).toString("hex");
  const upstream = new Upstream();
  const sockets = new ModelSockets(upstream, credential, watch);
  const lookups = new Lookups();
  const introductions = new Lookups(Date.now, ({ status, body }) => status === 200 && rpc(body).result !== undefined);
  let models: Server | undefined;
  const awoke = (slept: number) => {
    upstream.disconnect();
    sockets.awoke(slept);
  };
  const close = () => {
    models?.close();
    models?.closeAllConnections();
    local.close();
    local.closeAllConnections();
    upstream.disconnect();
    sockets.end();
    rmSync(dir, { recursive: true, force: true });
  };
  let localHost = "";
  let modelHost = "";
  const modelTarget = (req: IncomingMessage): Target | null => {
    if (req.headers.host !== modelHost || req.headers.origin !== undefined || !req.url?.startsWith(mount + "/")) return null;
    const [, of, path = ""] = /^(?:\/of\/([\w-]+))?(\/.*)$/.exec(req.url.slice(mount.length)) ?? [];
    if (!validPath(path) || !/^\/(?:anthropic|openai|chatgpt\/backend-api)\//.test(path)) return null;
    return { url: new URL("/model" + path, gateway), scope: path.startsWith("/anthropic/") ? "anthropic" : "openai", ...(of && { session: Buffer.from(of, "base64url").toString() }) };
  };
  const local = httpServer((req, res) => {
    const path = req.url ?? "";
    if (req.headers.host !== localHost || req.headers.origin !== undefined || req.headers.authorization !== "Bearer " + token) return res.writeHead(403).end();
    if (!validPath(path)) return res.writeHead(404).end();
    const handle = (url: URL, scope: Scope) => forward(req, res, { url, scope }, credential, upstream).catch(() => res.destroy());
    if (path === "/mcp" && services) return void toTools(req, res, { url: services.tools, scope: "tools" }, credential, upstream, introductions).catch(() => res.destroy());
    if (path === "/otlp/v1/logs" && services && req.method === "POST") return void handle(services.telemetry, "logs");
    if (path === "/v1/sprites/url-auth" && req.method === "POST") return void handle(new URL(path, gateway), "preview");
    if (KEY_PATH.test(path) && req.method === "GET") return void handle(new URL(path, gateway), "keys");
    const pathname = path.split("?", 1)[0];
    if (/^\/(?:git\/|github\/api\/repos\/|github\/auto-merge$)/.test(pathname)) return void handle(new URL(path, gateway), "git");
    if (LEGACY_PATH.test(path)) return void handle(new URL(path, gateway), "legacy");
    return res.writeHead(404).end();
  });
  try {
    models = httpsServer(await loopbackCertificate(cert), (req, res) => {
      const target = modelTarget(req);
      if (!target) return res.writeHead(req.url?.startsWith(mount + "/") && req.headers.host === modelHost && !req.headers.origin ? 404 : 403).end();
      if (req.method === "GET" && LOOKUPS.has(target.url.pathname)) {
        return void lookups.get(identity(target, req.headers), req.socket, () => lookUp(req, target, credential, upstream))
          .then(({ status, headers, body }) => res.writeHead(status, headers).end(body), () => res.writeHead(502).end());
      }
      const asked = target.session !== undefined && req.method === "POST" && INFERENCE.test(target.url.pathname)
        ? toModel(req, res, target, target.session, credential, upstream, watch())
        : forward(req, res, target, credential, upstream);
      void asked.catch(() => res.destroy());
    });
    models.on("upgrade", (req, socket, head) => {
      const target = modelTarget(req);
      if (!target || req.method !== "GET" || req.headers.upgrade?.toLowerCase() !== "websocket") return socket.destroy();
      void sockets.upgrade(req, socket, head, target);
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
    client, close, awoke,
    leave: () => sockets.leave(),
    reopen: (conversations: readonly string[]) => sockets.reopen(conversations),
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
          codex.chatgpt.accessToken = codexAccountPlaceholderJwt(codex.chatgpt);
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
    /** `machine` with model addresses of the session's own, so the box knows whose model does not answer. */
    forSession(machine: MachineAuth, session: SessionId): MachineAuth {
      return JSON.parse(JSON.stringify(machine).replaceAll(base, `${base}/of/${Buffer.from(session).toString("base64url")}`));
    },
  };
}
