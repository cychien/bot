// The model proxy swaps Box's provider-scoped credential for the selected login from the Vault.
//
// The upstream is fixed by the credential's kind, never by anything the machine sent, and so is the egress:
// chatgpt.com refuses Cloudflare Workers egress, so a ChatGPT sign-in leaves through Bucky's egress relay on Fly, which
// is handed the finished request, stores nothing, and holds the socket of a machine that sleeps.
import type { Env } from "./env";
import type { Identity } from "./identity";
import { LEND_MS, type MachineAuth, type MachineLogins, type ModelCredential, type ModelProvider, type RuntimeLeases } from "./modelauth";
import { recordCall } from "./telemetry";
import { chatgptPlaceholder, dropEpochs, machineCaller, placeholder, presentedToken, type MachineCaller } from "./tokens";
import { base64url, sha256 } from "./util";
import { vault, type Lent, type NotLent } from "./vault";

export const MODEL_ROUTES = ["anthropic", "openai", "chatgpt"] as const;
export type ModelRoute = (typeof MODEL_ROUTES)[number];

export const MODEL_UPSTREAM: Readonly<Record<ModelRoute, string>> = {
  anthropic: "https://api.anthropic.com",
  openai: "https://api.openai.com",
  chatgpt: "https://chatgpt.com",
};

export const RELAY_SKEW_MS = 30_000;
const OAUTH_BETA = "oauth-2025-04-20";

export function providerOf(route: ModelRoute): ModelProvider {
  return route === "anthropic" ? "anthropic" : "openai";
}

export function routeOf(credential: ModelCredential): ModelRoute {
  if (credential.provider === "anthropic") return "anthropic";
  return credential.kind === "subscription" ? "chatgpt" : "openai";
}

const NATIVE_API: Record<ModelRoute, RegExp> = {
  anthropic: /^\/(?:v\d+\/(?:messages|models|skills|mcp_servers|tools)|api\/(?:claude_code|hello))(?:\/|$)/,
  openai: /^\/v\d+\/(?:responses|models|codex|chat\/completions|images|audio|tools|skills|mcp)(?:\/|$)/,
  chatgpt: /^\/backend-api\/(?:codex|ps|plugins|connectors|wham|accounts\/verified_access)(?:\/|$)/,
};

export function allowed(route: ModelRoute, method: string, path: string): boolean {
  if (!/^(?:GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/.test(method)) return false;
  if (/\/\/|[\\?#;\s]|(?:^|\/)\.{1,2}(?:\/|$)|%(?:00|25|2e|2f|3f|23|5c|3b)|%(?![a-f0-9]{2})/i.test(path)) return false;
  return NATIVE_API[route].test(path);
}

// A denied app or optional feature says nothing about the validity of the model login.
function checksLogin(route: ModelRoute, path: string): boolean {
  if (route === "chatgpt") return /^\/backend-api\/(?:codex\/(?:models|responses)|wham\/accounts\/check)$/.test(path);
  return /^\/v1\/(?:messages|responses|models)$/.test(path);
}

export type Egress = "direct" | "relay";

export function egressOf(credential: ModelCredential): Egress {
  return routeOf(credential) === "chatgpt" ? "relay" : "direct";
}

export interface EgressRelay {
  url: string;
  secret: string;
}

export function egressRelay(env: Env): EgressRelay | null {
  return env.EGRESS_RELAY_URL && env.EGRESS_RELAY_SECRET ? { url: env.EGRESS_RELAY_URL.replace(/\/$/, ""), secret: env.EGRESS_RELAY_SECRET } : null;
}

const encoder = new TextEncoder();

/** The relay's signature over one request: the time, method, and path with query, newline-separated. */
export async function relayMac(secret: string, at: string, method: string, pathAndQuery: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return base64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(`${at}\n${method}\n${pathAndQuery}`))));
}

/** `upstream` as the relay should get it: the same request at the relay's origin, signed for the next RELAY_SKEW_MS. The
 * ticket for a socket that was left with the relay (services/egress/src/lines.ts) names the one of its machines that
 * holds it. */
export async function relayRequest(relay: EgressRelay, upstream: Request, now: number): Promise<Request> {
  const url = new URL(upstream.url);
  const pathAndQuery = url.pathname + url.search;
  const at = String(now);
  const headers = new Headers(upstream.headers);
  headers.set("x-relay-id", crypto.randomUUID());
  headers.set("x-relay-at", at);
  headers.set("x-relay-mac", await relayMac(relay.secret, at, upstream.method, pathAndQuery));
  const ticket = headers.get("x-bucky-line");
  if (ticket) headers.set("fly-prefer-instance-id", ticket.split(".")[0]!);
  return new Request(relay.url + pathAndQuery, { method: upstream.method, headers, body: upstream.body, redirect: "manual" });
}

const DROPPED = /^(?:x-api-key|x-(?:http-)?method(?:-override)?|x-(?:original|rewrite)-url|authorization|proxy-authorization|cookie|chatgpt-account-id|host|forwarded|x-real-ip|true-client-ip|x-forwarded-.*|cf-.*|x-relay-.*|connection|keep-alive|transfer-encoding|te|trailer|proxy-connection)$/i;

/** `request` as the upstream should get it: same method, path, query and body at the credential's upstream, every
 * auth, cookie, account and routing header the machine sent replaced by the credential's own. */
export function swap(request: Request, route: ModelRoute, upstreamPath: string, credential: ModelCredential): Request {
  const headers = new Headers();
  for (const [name, value] of request.headers) if (!DROPPED.test(name)) headers.set(name, value);
  const betas = (headers.get("anthropic-beta") ?? "").split(",").map((b) => b.trim()).filter((b) => b && b !== OAUTH_BETA);
  if (credential.provider === "anthropic" && credential.kind === "subscription") {
    headers.set("authorization", `Bearer ${credential.token}`);
    headers.set("anthropic-beta", [...betas, OAUTH_BETA].join(","));
  } else if (credential.provider === "anthropic") {
    headers.set("x-api-key", credential.key);
    if (betas.length) headers.set("anthropic-beta", betas.join(","));
    else headers.delete("anthropic-beta");
  } else if (credential.kind === "subscription") {
    headers.set("authorization", `Bearer ${credential.accessToken}`);
    headers.set("chatgpt-account-id", credential.accountId);
  } else {
    headers.set("authorization", `Bearer ${credential.key}`);
  }
  const search = new URL(request.url).search;
  const hasBody = request.method !== "GET" && request.method !== "HEAD";
  return new Request(MODEL_UPSTREAM[route] + upstreamPath + search, { method: request.method, headers, body: hasBody ? request.body : null, redirect: "manual" });
}

const lent = new Map<string, Lent>();
const borrowing = new Map<string, Promise<Lent | NotLent>>();

function lentKey(caller: MachineCaller, provider: ModelProvider): string {
  return `${caller.who.account}:${caller.who.bot}:${caller.epoch ?? "legacy"}:${provider}`;
}

function forget(caller: MachineCaller): void {
  const prefix = `${caller.who.account}:${caller.who.bot}:`;
  for (const key of lent.keys()) if (key.startsWith(prefix)) lent.delete(key);
  for (const key of borrowing.keys()) if (key.startsWith(prefix)) borrowing.delete(key);
}

async function borrowModel(env: Env, caller: MachineCaller, provider: ModelProvider, started: number) {
  const key = lentKey(caller, provider);
  const cached = lent.get(key);
  if (cached && cached.until > started) return { key, source: "cached", answer: cached } as const;
  lent.delete(key);
  const pending = borrowing.get(key);
  if (pending) return { key, source: "shared", answer: await pending } as const;

  const { account, bot } = caller.who;
  const request = vault(env, account).lendModel(account, bot, caller.epoch, provider).then((answer) => {
    if ("refused" in answer) return answer;
    return { ...answer, until: Math.min(answer.until, started + LEND_MS) };
  });
  borrowing.set(key, request);
  try {
    const answer = await request;
    if (!("refused" in answer) && borrowing.get(key) === request) {
      lent.set(key, answer);
      if (lent.size > 5000) lent.delete(lent.keys().next().value!);
    }
    return { key, source: "vault", answer } as const;
  } finally {
    if (borrowing.get(key) === request) borrowing.delete(key);
  }
}

/** An error in the shape each provider's client reads, so a harness shows its own "sign in" message, not a retry. */
function providerError(route: ModelRoute, status: number, message: string): Response {
  const type = status === 401 ? "authentication_error" : status === 403 ? "permission_error" : status === 404 ? "not_found_error" : "api_error";
  const body = route === "anthropic" ? { type: "error", error: { type, message } } : { error: { message, type, code: null } };
  return Response.json(body, { status });
}

/** One machine request to `/model/<route><path>`, swapped and sent upstream; the answer streams back untouched. */
export async function modelProxy(request: Request, env: Env, ctx: ExecutionContext, route: ModelRoute, path: string): Promise<Response> {
  const started = Date.now();
  const provider = providerOf(route);
  const caller = await machineCaller(env, presentedToken(request), started, provider);
  if (!caller) return providerError(route, 401, "This machine's bot token is not valid. Ask the owner to restart the bot.");
  if (!allowed(route, request.method, path)) {
    const namespace = /^\/(backend-api|v\d+|api)\/([a-z_][a-z_-]{0,39})(?:\/|$)/.exec(path);
    const subject = namespace ? `/${namespace[1]}/${(await sha256(namespace[2])).slice(0, 12)}` : "unknown";
    console.warn(JSON.stringify({ "event.name": "gateway.model_route_blocked", route, method: request.method, namespace: subject }));
    recordCall(env, ctx, {
      account: caller.who.account, bot: caller.who.bot, machine: caller.who.legacyMachine ?? caller.who.bot,
      operation: `model.${route}.blocked`, session: null, agent: null, provider: route, subject, via: "proxy",
      estimateUsd: 0, chargedUsd: null, ok: false, status: 404, started,
    });
    const response = providerError(route, 404, "Bucky Gateway does not support this provider route. Check Gateway compatibility. No additional Connection is needed.");
    response.headers.set("x-bucky-error", "unsupported_model_route");
    return response;
  }
  const { key, source, answer } = await borrowModel(env, caller, provider, started);
  if ("refused" in answer) {
    if (answer.refused === "stale") {
      dropEpochs(caller.who.account);
      forget(caller);
    }
    return providerError(route, answer.refused === "broken" ? 503 : 401, answer.message);
  }
  const credential = answer;
  if (routeOf(credential.value) !== route) {
    return providerError(route, 403, `This bot runs ${provider === "openai" ? "OpenAI" : "Anthropic"} on ${routeOf(credential.value) === "chatgpt" ? "a ChatGPT sign-in" : "an API key"}, not through /model/${route}.`);
  }
  let response = await forwardModel(request, env, ctx, caller, route, path, credential, source, started);
  if (response.status === 401 && checksLogin(route, path)) {
    if (lent.get(key) === credential) lent.delete(key);
    const login = credential.value.login;
    if (credential.value.provider === "openai" && credential.value.kind === "subscription") {
      await response.body?.cancel();
      const { account, bot } = caller.who;
      const again = Date.now();
      const renewed = await vault(env, account).lendModel(account, bot, caller.epoch, provider, { login, accessToken: credential.value.accessToken });
      if ("refused" in renewed) {
        if (renewed.refused === "stale") {
          dropEpochs(account);
          forget(caller);
        }
        return providerError(route, renewed.refused === "broken" ? 503 : 401, renewed.message);
      }
      if (renewed.value.login !== login || routeOf(renewed.value) !== route) return providerError(route, 401, "The model sign-in changed. Try again.");
      // A streaming inference body cannot be safely replayed. Codex can issue its own next request.
      if (request.method !== "GET") return providerError(route, 401, "ChatGPT sign-in refreshed. Retry the request.");
      response = await forwardModel(request, env, ctx, caller, route, path, renewed, "vault", again);
      if (response.status === 401) {
        await response.body?.cancel();
        await vault(env, account).markModelLogin(login, "expired");
        return providerError(route, 401, "ChatGPT refused the refreshed sign-in. Sign in again from Global settings > Model sign-ins.");
      }
    } else {
      ctx.waitUntil(vault(env, caller.who.account).markModelLogin(login, "expired"));
    }
  } else if (response.ok && credential.state !== "ok" && checksLogin(route, path)) {
    credential.state = "ok";
    ctx.waitUntil(vault(env, caller.who.account).markModelLogin(credential.value.login, "ok"));
  }
  if (response.status === 101) return response;
  const headers = new Headers(response.headers);
  for (const name of ["set-cookie", "cf-ray", "server"]) headers.delete(name);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

async function forwardModel(request: Request, env: Env, ctx: ExecutionContext, caller: MachineCaller, route: ModelRoute, path: string, credential: Lent, source: "cached" | "shared" | "vault", started: number): Promise<Response> {
  let upstream = swap(request, route, path, credential.value);
  if (egressOf(credential.value) === "relay") {
    const relay = egressRelay(env);
    if (!relay) return providerError(route, 503, "ChatGPT sign-in is not available right now.");
    upstream = await relayRequest(relay, upstream, Date.now());
  }
  const dispatched = Date.now();
  let response: Response;
  try {
    response = await fetch(upstream);
  } catch (error) {
    console.warn(JSON.stringify({ "event.name": "gateway.model_unreached", route, ms: Date.now() - dispatched, message: (error as Error).message }));
    return providerError(route, 502, `${MODEL_UPSTREAM[route]} did not answer.`);
  }
  const record = (status: number) =>
    recordCall(env, ctx, {
      account: caller.who.account,
      machine: caller.who.legacyMachine ?? caller.who.bot,
      bot: caller.who.bot,
      session: null,
      agent: null,
      operation: `model.${route}`,
      modelTiming: {
        source, gatewayMs: dispatched - started, upstreamHeadersMs: Date.now() - dispatched,
        relayId: upstream.headers.get("x-relay-id"),
        transport: upstream.headers.get("upgrade")?.toLowerCase() === "websocket" ? "websocket" : "http",
      },
      provider: route,
      subject: checksLogin(route, path) ? path : path.split("/").slice(0, 3).join("/"),
      via: egressOf(credential.value),
      estimateUsd: 0,
      chargedUsd: null,
      ok: status < 400,
      status,
      started,
    });
  record(response.status);
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel();
    return providerError(route, 502, "The model provider answered with a redirect, which is never followed.");
  }
  if (response.status === 401 && response.headers.get("x-relay-error") === "authentication") {
    await response.body?.cancel();
    return providerError(route, 502, "The ChatGPT relay refused the gateway. Try again later.");
  }
  return response;
}

export function machineGitConfig(gatewayOrigin: string, token: string): Record<string, string> {
  return {
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: `url.${gatewayOrigin}/git/.insteadOf`,
    GIT_CONFIG_VALUE_0: "bucky://github.com/",
    GIT_CONFIG_KEY_1: `http.${gatewayOrigin}/git/.extraHeader`,
    GIT_CONFIG_VALUE_1: `Authorization: Bearer ${token}`,
  };
}

/** Older launchers receive placeholders for their existing token until they opt into scoped credentials. */
export async function machineAuth(env: Env, who: Identity, token: string, gatewayOrigin: string, leases?: RuntimeLeases): Promise<MachineAuth> {
  const logins = await vault(env, who.account).machineLogins(who.account, who.bot);
  const claude = logins.anthropic
    ? {
        env: {
          ANTHROPIC_BASE_URL: `${gatewayOrigin}/model/anthropic`,
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
          ...(logins.anthropic === "api-key"
            ? { ANTHROPIC_API_KEY: placeholder("anthropic-key", leases?.anthropic ?? token) }
            : { CLAUDE_CODE_OAUTH_TOKEN: placeholder("anthropic-subscription", leases?.anthropic ?? token) }),
        },
      }
    : null;
  return { claude, codex: codexAuth(logins.openai, leases?.openai ?? token, gatewayOrigin), git: machineGitConfig(gatewayOrigin, leases?.git ?? token), leases };
}

const toml = (value: string) => JSON.stringify(value);

/** Codex's routes: an API key through a provider of the gateway's, keyed by the placeholder; a ChatGPT sign-in through
 * the gateway's ChatGPT route, signed in with a placeholder login whose account id is the real one, since ChatGPT
 * routes by it. */
function codexAuth(account: MachineLogins["openai"], token: string, gatewayOrigin: string): MachineAuth["codex"] {
  if (!account) return null;
  if (account.kind === "api-key") {
    return {
      env: { BUCKY_OPENAI_KEY: placeholder("openai-key", token) },
      config: {
        model_provider: toml("bucky"),
        "model_providers.bucky.name": toml("Bucky"),
        "model_providers.bucky.base_url": toml(`${gatewayOrigin}/model/openai/v1`),
        "model_providers.bucky.env_key": toml("BUCKY_OPENAI_KEY"),
        "model_providers.bucky.wire_api": toml("responses"),
      },
      chatgpt: null,
    };
  }
  return {
    env: {},
    config: { chatgpt_base_url: toml(`${gatewayOrigin}/model/chatgpt/backend-api/`), openai_base_url: toml(`${gatewayOrigin}/model/chatgpt/backend-api/codex`) },
    chatgpt: { accessToken: chatgptPlaceholder(token, account, Date.now()), accountId: account.accountId, planType: account.planType },
  };
}
