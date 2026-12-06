import { AccessError, adminEmail, sameOrigin } from "./access";
import type { Env } from "./env";
import { installationTokenRoute } from "./github";
import { type GrantStatus, Ledger, type Passkey, grantRequestProblem, ledger, tokenNameProblem } from "./ledger";
import { type GoogleApi, type Operation, OPERATIONS, type Provider, type Task, menu, validate } from "./operations";
import { PasskeyError, assertionOptions, register, registrationOptions, verifyAssertion } from "./passkey";
import { adminPage, approvalPage, decidedPage, grantPage, messagePage, tokenCreatedPage } from "./pages";
import { AGENT_HEADER, SESSION_HEADER, canonical, grantAsks, json, sha256, usd } from "./util";
import { forwardLogs, recordCall } from "./telemetry";

export { Ledger };
export { GatewayRpc } from "./rpc";

const DATAFORSEO_BASE = "https://api.dataforseo.com/v3";
const DATAFORSEO_OK = 20000;
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_ADS_VERSION = "v26";
const PROVIDERS: Record<Provider, { label: string; secrets: (keyof Env)[] }> = {
  dataforseo: { label: "DataForSEO", secrets: ["DATAFORSEO_LOGIN", "DATAFORSEO_PASSWORD"] },
  google: { label: "Google", secrets: ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "GOOGLE_REFRESH_TOKEN"] },
};
const TOKEN_MARGIN_MS = 60_000;
let googleToken: { refresh: string; value: string; expires: number } | null = null;
const RUN_HEADER = "x-skills-run";

async function client(request: Request, env: Env): Promise<string | Response> {
  const match = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "");
  const name = match ? await ledger(env).tokenName(match[1]) : null;
  return name ?? json({ error: "unauthorized", message: "Send a machine token the gateway issued: Authorization: Bearer <token>." }, 401);
}

function describe(op: Operation, task: Task): string {
  const parts: string[] = [];
  if (Array.isArray(task.keywords)) parts.push(`${task.keywords.length} keywords (${(task.keywords as string[]).slice(0, 3).join(", ")}${task.keywords.length > 3 ? ", ..." : ""})`);
  for (const key of ["keyword", "target", "limit", "depth", "language_code", "location_code"]) {
    if (key in task) parts.push(`${key} ${String(task[key])}`);
  }
  return `${op.name}: ${parts.join(", ")}`.slice(0, 400);
}

async function notify(env: Env, title: string, text: string, url: string): Promise<void> {
  if (!env.NTFY_TOPIC) return;
  try {
    const response = await fetch(`${env.NTFY_BASE || "https://ntfy.sh"}/${env.NTFY_TOPIC}`, {
      method: "POST",
      body: text,
      headers: { Title: title, Click: url, Priority: "high", Tags: "moneybag", Actions: `view, Open, ${url}` },
    });
    if (!response.ok) console.log(JSON.stringify({ "event.name": "gateway.notify_failed", status: response.status }));
  } catch (error) {
    console.log(JSON.stringify({ "event.name": "gateway.notify_failed", error: String(error) }));
  }
}

function heldMessage(price: number, ticketUrl: string, grant: GrantStatus | null, origin: string): string {
  const one = `Approve this one call (${usd(price)}) with the user's passkey at ${ticketUrl}; then rerun the same request.`;
  if (!grant) return `Needs the user's approval. ${one}`;
  if (grant.status === "pending") {
    return `This run's autonomous spending is not allowed yet. The user allows it once for the whole run at ${origin}/approve/grant/${grant.id}, or approves just this call. ${one}`;
  }
  if (grant.status === "active") {
    return `This run may spend ${usd(Math.max(grant.cap_usd - grant.spent_usd, 0))} more of the ${usd(grant.cap_usd)} the user allowed, and this call needs ${usd(price)}. ${one}`;
  }
  return `This run's spending grant has ended. ${one}`;
}

function googleBase(api: GoogleApi, env: Env): string {
  if (api === "search-console") return "https://www.googleapis.com/webmasters/v3";
  if (api === "url-inspection") return "https://searchconsole.googleapis.com/v1/urlInspection/index:inspect";
  return `https://googleads.googleapis.com/${env.GOOGLE_ADS_VERSION || GOOGLE_ADS_VERSION}`;
}

async function googleAccess(env: Env): Promise<string> {
  const refresh = env.GOOGLE_REFRESH_TOKEN!;
  if (googleToken && googleToken.refresh === refresh && googleToken.expires - TOKEN_MARGIN_MS > Date.now()) return googleToken.value;
  const answer = await fetch(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID!, client_secret: env.GOOGLE_CLIENT_SECRET!, refresh_token: refresh, grant_type: "refresh_token" }).toString(),
  });
  const body = (await answer.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string; error_description?: string };
  if (!answer.ok || !body.access_token) {
    throw new Error(`Google refused the gateway's refresh token (${body.error ?? answer.status}${body.error_description ? `: ${body.error_description}` : ""}); reconnect Google and update GOOGLE_REFRESH_TOKEN`);
  }
  googleToken = { refresh, value: body.access_token, expires: Date.now() + (body.expires_in ?? 3600) * 1000 };
  return googleToken.value;
}

async function send(op: Operation, task: Task, env: Env): Promise<Response> {
  if (op.provider === "dataforseo") {
    return fetch(`${env.DATAFORSEO_BASE || DATAFORSEO_BASE}/${op.path}`, {
      method: op.method,
      headers: { authorization: `Basic ${btoa(`${env.DATAFORSEO_LOGIN}:${env.DATAFORSEO_PASSWORD}`)}`, "content-type": "application/json" },
      body: op.method === "POST" ? JSON.stringify([task]) : undefined,
    });
  }
  const target = op.target!(task);
  const answer = await fetch(`${googleBase(target.api, env)}${target.path}`, {
    method: op.method,
    headers: { authorization: `Bearer ${await googleAccess(env)}`, "content-type": "application/json", ...target.headers },
    body: op.method === "POST" ? JSON.stringify(target.body) : undefined,
  });
  if (answer.status === 401) googleToken = null;
  return answer;
}

// TODO: becomes the HTTP adapter over runCall (call.ts), so the route and GatewayRpc.call share one decider:
//   token = client(); method check; task = parse body
//   return httpAnswer(await runCall(env, ctx, origin(env, request), name, task,
//     { machine: token, session: SESSION_HEADER, agent: AGENT_HEADER, runToken: RUN_HEADER }, "http", null))
async function execute(request: Request, env: Env, ctx: ExecutionContext, provider: Provider, name: string): Promise<Response> {
  const token = await client(request, env);
  if (token instanceof Response) return token;
  const op = OPERATIONS.get(name);
  if (!op || op.provider !== provider) return json({ error: "unknown_operation", message: `No ${provider} operation ${name}; GET /v1/operations lists them.` }, 404);
  if (request.method !== op.method) return json({ error: "method_not_allowed", message: `${name} takes ${op.method}.` }, 405);
  let task: Task = {};
  if (op.method === "POST") {
    try {
      task = (await request.json()) as Task;
    } catch {
      return json({ error: "invalid_json", message: "The body must be one task as a JSON object." }, 400);
    }
  }
  const problems = validate(op, task);
  if (problems.length) return json({ error: "invalid_params", operation: name, problems }, 400);
  const { label, secrets } = PROVIDERS[provider];
  if (secrets.some((secret) => !env[secret])) {
    return json({ error: "not_configured", message: `The gateway has no ${label} credentials; set ${secrets.join(", ")}.` }, 503);
  }
  const price = op.price(task);
  const detail = describe(op, task);
  const origin = new URL(request.url).origin;
  const decision = await ledger(env).begin({
    token,
    runToken: request.headers.get(RUN_HEADER),
    session: request.headers.get(SESSION_HEADER),
    redeem: null,
    bound: false,
    operation: name,
    requestHash: await sha256(`${name}\n${canonical(task)}`),
    usd: price,
    detail,
  });
  if (decision.kind === "denied") {
    return json(
      {
        error: "denied",
        ticket: decision.ticket,
        operation: name,
        message: `The user denied this exact request (ticket ${decision.ticket}${decision.by ? `, by ${decision.by}` : ""}). Do not retry it; work without it or ask the user.`,
      },
      403,
    );
  }
  if (decision.kind === "approval") {
    const ticketUrl = `${origin}/approve/${decision.ticket}`;
    // TODO: announce(env, { kind: "ticket", ... }) (notices.ts), which pushes ntfy and the chat card.
    if (decision.created) ctx.waitUntil(notify(env, "Approve spending", `${usd(price)} for ${label} ${detail}`, ticketUrl));
    return json(
      {
        error: "approval_required",
        ticket: decision.ticket,
        operation: name,
        price_usd: price,
        approve_url: ticketUrl,
        grant: decision.grant && { id: decision.grant.id, status: decision.grant.status, cap_usd: decision.grant.cap_usd, spent_usd: decision.grant.spent_usd },
        message: heldMessage(price, ticketUrl, decision.grant, origin),
      },
      402,
    );
  }
  const call = {
    machine: token,
    session: request.headers.get(SESSION_HEADER),
    agent: request.headers.get(AGENT_HEADER),
    operation: name,
    provider,
    via: decision.via,
    estimateUsd: price,
    started: Date.now(),
  };
  let upstream: Response;
  try {
    upstream = await send(op, task, env);
  } catch (error) {
    await ledger(env).settle(decision.charge, null, false);
    recordCall(env, ctx, { ...call, chargedUsd: null, ok: false, status: null });
    return json({ error: "upstream_unreachable", message: `${label} did not answer: ${error instanceof Error ? error.message : String(error)}` }, 502);
  }
  const text = await upstream.text();
  let body: { status_code?: number; cost?: number } = {};
  try {
    body = JSON.parse(text);
  } catch {
    body = {};
  }
  const charged = provider === "dataforseo" && typeof body.cost === "number" ? body.cost : null;
  const ok = upstream.ok && (provider !== "dataforseo" || body.status_code === DATAFORSEO_OK);
  await ledger(env).settle(decision.charge, charged, ok);
  recordCall(env, ctx, { ...call, chargedUsd: charged, ok, status: upstream.status });
  console.log(
    JSON.stringify({
      "event.name": "gateway.execute_tool",
      "gen_ai.operation.name": "execute_tool",
      "gen_ai.tool.name": `${provider}.${name}`,
      "gateway.token": token,
      "gateway.via": decision.via,
      "gateway.grant": decision.grant ?? null,
      "gateway.estimate_usd": price,
      "gateway.charged_usd": charged,
      "gateway.ok": ok,
      "http.response.status_code": upstream.status,
    }),
  );
  return new Response(text, {
    status: upstream.status,
    headers: {
      "content-type": upstream.headers.get("content-type") ?? "application/json",
      "x-gateway-charge": decision.charge,
      "x-gateway-via": decision.via,
      "x-gateway-estimate-usd": String(price),
      ...(charged === null ? {} : { "x-gateway-charged-usd": String(charged) }),
    },
  });
}

async function grants(request: Request, env: Env, ctx: ExecutionContext, path: string): Promise<Response> {
  const token = await client(request, env);
  if (token instanceof Response) return token;
  const book = ledger(env);
  const origin = new URL(request.url).origin;
  if (path === "/v1/grants" && request.method === "POST") {
    let body: { run?: unknown; label?: unknown; cap_usd?: unknown; basis?: unknown; commands?: unknown };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return json({ error: "invalid_json", message: 'The body must be {"run": "<run id>", "label": "<what the run does>", "cap_usd": <dollars>, "basis": "<which paid calls>", "commands": ["<exact command>"]}.' }, 400);
    }
    if (typeof body.run !== "string" || !body.run.trim()) return json({ error: "invalid_params", message: "run must name the run." }, 400);
    const commands = body.commands ?? [];
    const problem = grantRequestProblem(body.cap_usd, body.basis ?? "", commands);
    if (problem) return json({ error: "invalid_params", message: problem }, 400);
    const capUsd = body.cap_usd as number;
    const label = typeof body.label === "string" && body.label.trim() ? body.label.trim() : body.run;
    const allowed = (commands as string[]).map((c) => c.trim());
    const { grant, runToken } = await book.requestGrant(token, body.run.trim(), label, capUsd, String(body.basis ?? "").trim(), allowed);
    const approveUrl = `${origin}/approve/grant/${grant.id}`;
    // TODO: announce(env, { kind: "grant", ..., session: request.headers.get(SESSION_HEADER) }), and store the session.
    ctx.waitUntil(notify(env, `Allow a run to ${grantAsks(capUsd, allowed.length)}`, `${token}: ${label}`, approveUrl));
    return json({ grant: grant.id, status: grant.status, run_token: runToken, approve_url: approveUrl }, 201);
  }
  const runToken = request.headers.get(RUN_HEADER);
  const grant = runToken ? await book.grantByToken(runToken) : null;
  if (!grant) return json({ error: "no_grant", message: `Send the run token from POST /v1/grants in the ${RUN_HEADER} header.` }, 404);
  if (path === "/v1/grants/current" && request.method === "GET") {
    return json({ grant: grant.id, status: grant.status, cap_usd: grant.cap_usd, spent_usd: grant.spent_usd, commands: grant.commands, approve_url: `${origin}/approve/grant/${grant.id}` });
  }
  if (path === "/v1/grants/current/end" && request.method === "POST") {
    const ended = await book.endGrant(grant.id);
    return json({ grant: grant.id, status: ended?.status, spent_usd: ended?.spent_usd });
  }
  return json({ error: "not_found" }, 404);
}

// Lets the agent that asked wait for the owner's answer instead of the owner telling it.
async function decisionStatus(request: Request, env: Env, kind: "tickets" | "grants", id: string): Promise<Response> {
  const token = await client(request, env);
  if (token instanceof Response) return token;
  const book = ledger(env);
  const found = kind === "tickets" ? await book.ticket(id) : await book.grant(id);
  if (!found || found.token !== token) return json({ error: "not_found", message: `This machine asked for no ${id}.` }, 404);
  return json({ id: found.id, status: found.status });
}

async function jsonBody(request: Request): Promise<Record<string, unknown>> {
  try {
    return (await request.json()) as Record<string, unknown>;
  } catch {
    return {};
  }
}

const DECISIONS = { ticket: ["approve", "deny"], grant: ["allow", "decline"] } as const;

async function decision(request: Request, kind: keyof typeof DECISIONS): Promise<string | null> {
  const wanted = String((await jsonBody(request)).decision ?? "");
  return (DECISIONS[kind] as readonly string[]).includes(wanted) ? wanted : null;
}

// Approval pages sit outside Cloudflare Access: every decision needs the owner's passkey, which is the real authority.
async function approval(request: Request, env: Env, path: string): Promise<Response> {
  if (request.method === "POST" && !sameOrigin(request)) return json({ message: "This must be sent from the gateway's own page." }, 403);
  const book = ledger(env);
  const hasPasskey = async () => ((await book.passkeys()) as Passkey[]).length > 0;
  try {
    const ticketStep = /^\/approve\/(t_[A-Za-z0-9_-]+)(?:\/(options|verify))?$/.exec(path);
    if (ticketStep) {
      const [, id, step] = ticketStep;
      const found = await book.ticket(id);
      if (!found) return messagePage("No such request", `There is no request ${id}.`, 404);
      if (!step && request.method === "GET") return approvalPage(found, await hasPasskey());
      if (request.method !== "POST" || !step) return json({ message: "Not found." }, 404);
      if (found.status !== "pending") return json({ message: `This request is ${found.status}, not waiting for a decision.` }, 409);
      if (step === "options") {
        const chosen = await decision(request, "ticket");
        if (!chosen) return json({ message: "decision must be approve or deny." }, 400);
        return json(await assertionOptions(book, request, "ticket", id, { decision: chosen }));
      }
      const body = await jsonBody(request);
      const { data, passkey } = await verifyAssertion(book, request, String(body.challengeId), "ticket", id, body.response as never);
      await book.decide(id, (data as { decision: string }).decision === "approve", `passkey ${passkey}`);
      // TODO: ctx.waitUntil(announce(env, { kind: "decided", id, status, session: book.sessionOf(id) })), likewise for
      // a grant allowed or declined below, so the chat card shows the decision and an idle session hears of it.
      return json({ next: `/approve/${id}` });
    }
    const grantStep = /^\/approve\/grant\/(g_[A-Za-z0-9_-]+)(?:\/(options|verify))?$/.exec(path);
    if (grantStep) {
      const [, id, step] = grantStep;
      const found = await book.grant(id);
      if (!found) return messagePage("No such grant", `There is no grant ${id}.`, 404);
      if (!step && request.method === "GET") return grantPage(found, await hasPasskey(), menu());
      if (request.method !== "POST" || !step) return json({ message: "Not found." }, 404);
      if (found.status !== "pending") return json({ message: `This grant is ${found.status}, not waiting to be allowed.` }, 409);
      if (step === "options") {
        const chosen = await decision(request, "grant");
        if (!chosen) return json({ message: "decision must be allow or decline." }, 400);
        return json(await assertionOptions(book, request, "grant", id, { decision: chosen }));
      }
      const body = await jsonBody(request);
      const { data, passkey } = await verifyAssertion(book, request, String(body.challengeId), "grant", id, body.response as never);
      if ((data as { decision: string }).decision === "allow") await book.approveGrant(id, `passkey ${passkey}`);
      else await book.endGrant(id);
      return json({ next: `/approve/grant/${id}` });
    }
  } catch (error) {
    return json({ message: error instanceof Error ? error.message : String(error) }, 400);
  }
  return messagePage("Not found", `Nothing at ${path}.`, 404);
}

async function owner(request: Request, env: Env, path: string): Promise<Response> {
  let email: string;
  try {
    email = await adminEmail(request, env);
  } catch (error) {
    if (error instanceof AccessError) return messagePage("Not allowed", error.message, error.status);
    throw error;
  }
  if (request.method === "POST" && !sameOrigin(request)) return messagePage("Not allowed", "This must be sent from the gateway's own page.", 403);
  const book = ledger(env);
  const hasPasskey = async () => ((await book.passkeys()) as Passkey[]).length > 0;
  try {
    if (path === "/admin/passkeys/options" && request.method === "POST") {
      const name = String((await jsonBody(request)).name ?? "passkey");
      if (await hasPasskey()) return json({ authorize: true, ...(await assertionOptions(book, request, "authorize-register", "owner", { name })) });
      if (await book.bootstrapped()) {
        return json({ message: "Every passkey was removed; a new first passkey needs the owner to reset the gateway's ledger." }, 409);
      }
      return json(await registrationOptions(book, request, email, name));
    }
    if (path === "/admin/passkeys/authorize" && request.method === "POST") {
      const body = await jsonBody(request);
      const { data } = await verifyAssertion(book, request, String(body.challengeId), "authorize-register", "owner", body.response as never);
      return json(await registrationOptions(book, request, email, String((data as { name?: string }).name ?? "passkey")));
    }
    if (path === "/admin/passkeys/register" && request.method === "POST") {
      const body = await jsonBody(request);
      await register(book, request, String(body.challengeId), body.response as never);
      return json({ next: "/admin" });
    }
    if (path === "/admin" && request.method === "GET") {
      return adminPage({
        email,
        status: await book.status(),
        tokens: await book.tokens(),
        tickets: await book.tickets(),
        grants: await book.grants(),
        passkeys: await book.passkeys(),
        bootstrapped: await book.bootstrapped(),
        audit: await book.audit(),
      });
    }
    const endGrant = /^\/admin\/grants\/(g_[A-Za-z0-9_-]+)\/end$/.exec(path);
    if (endGrant && request.method === "POST") {
      await book.endGrant(endGrant[1]);
      return Response.redirect(new URL("/admin", request.url).toString(), 303);
    }
    if (path === "/admin/tokens" && request.method === "POST") {
      const name = String((await request.formData()).get("name") ?? "");
      const problem = tokenNameProblem(name);
      if (problem) return messagePage("Could not do that", problem, 400);
      return tokenCreatedPage(name, await book.createToken(name));
    }
    const revoke = /^\/admin\/tokens\/([A-Za-z0-9._-]+)\/revoke$/.exec(path);
    if (revoke && request.method === "POST") {
      await book.revokeToken(revoke[1]);
      return Response.redirect(new URL("/admin", request.url).toString(), 303);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof PasskeyError || request.headers.get("content-type")?.includes("application/json")) return json({ message }, 400);
    return messagePage("Could not do that", message, 400);
  }
  return messagePage("Not found", `Nothing at ${path}.`, 404);
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === "/v1/operations") {
      const token = await client(request, env);
      return token instanceof Response ? token : json({ operations: menu() });
    }
    if (path === "/v1/status") {
      const token = await client(request, env);
      if (token instanceof Response) return token;
      const runToken = request.headers.get(RUN_HEADER);
      const grant = runToken ? await ledger(env).grantByToken(runToken) : null;
      return json({ token, ...(await ledger(env).status()), grant: grant && { id: grant.id, status: grant.status, cap_usd: grant.cap_usd, spent_usd: grant.spent_usd } });
    }
    if (path === "/otlp/v1/logs" && request.method === "POST") {
      const token = await client(request, env);
      return token instanceof Response ? token : forwardLogs(request, env, token);
    }
    if (path === "/v1/github/installation-token" && request.method === "POST") {
      const token = await client(request, env);
      return token instanceof Response ? token : installationTokenRoute(request, env, ctx, token);
    }
    const op = /^\/v1\/(dataforseo|google)\/([a-z-]+)$/.exec(path);
    if (op) return execute(request, env, ctx, op[1] as Provider, op[2]);
    const decided = /^\/v1\/(tickets|grants)\/([tg]_[A-Za-z0-9_-]+)$/.exec(path);
    if (decided && request.method === "GET") return decisionStatus(request, env, decided[1] as "tickets" | "grants", decided[2]);
    if (path === "/v1/grants" || path.startsWith("/v1/grants/")) return grants(request, env, ctx, path);
    if (path.startsWith("/approve/")) return approval(request, env, path);
    if (path === "/admin" || path.startsWith("/admin/")) return owner(request, env, path);
    return json({ error: "not_found" }, 404);
  },
} satisfies ExportedHandler<Env>;
