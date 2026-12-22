import { codingSignal } from "./pulls";
// Webhooks from connectors. A Slack event arrives at its connection's own URL (`/hooks/slack/<account>/<hook>`), is
// verified with that app's signing secret, answered at once, and handed to the account's Desk afterwards; the gateway
// decides nothing about rules or who may ask. A note the Desk returns for the sender goes to them alone.
import { ACCOUNT_ID, type AccountId } from "./identity";
import type { Env } from "./env";
import { connectorEvent, slackEvent, verified, type SlackEvent } from "./connectors/slack";
import type { SlackHook } from "./connectors/slackstore";
import { type LinkState, type OwnerToken, githubHappening, installationOwned, userInstallations, ownerToken, readLinkState, readOwnerState } from "./connectors/github";
import { exchangeCode, PRODUCT_NAMES, pushedMail, readGoogleState, verifyPush } from "./connectors/google";
import { githubLabel, type ConnectorEvent } from "./connector";
import type { BotId } from "./identity";
import { vault } from "./vault";

const SLACK_HOOK = /^\/hooks\/slack\/([a-z0-9]+)\/([A-Za-z0-9_-]{16,64})$/;

export function isSlackHook(path: string): boolean {
  return SLACK_HOOK.test(path) || path === "/hooks/slack/installed";
}

export async function slackHooks(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === "/hooks/slack/installed" && request.method === "GET") return installed(env, url);
  const route = SLACK_HOOK.exec(url.pathname);
  if (!route || request.method !== "POST" || !ACCOUNT_ID.test(route[1]!)) return new Response("Not found", { status: 404 });
  const account = route[1] as AccountId;
  const body = await request.text();
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(body) as Record<string, unknown>;
  } catch {
    return new Response("Bad request", { status: 400 });
  }
  // Slack checks the URL while it makes the app, before its signing secret is ours to check with; echoing the
  // challenge proves and grants nothing.
  if (payload.type === "url_verification" && typeof payload.challenge === "string") return new Response(payload.challenge, { headers: { "content-type": "text/plain" } });
  const box = vault(env, account);
  const hook = await box.slackHook(account, route[2]!);
  const now = Date.now();
  if (!hook || !(await verified(hook.signingSecret, request.headers.get("x-slack-request-timestamp"), request.headers.get("x-slack-signature"), body, now))) {
    return new Response("Unauthorized", { status: 401 });
  }
  const event = hook.state === "ok" ? slackEvent(payload, hook.botUser) : null;
  if (event) ctx.waitUntil(deliver(env, account, hook, event, now, request.headers.get("x-slack-retry-num")));
  return new Response(null, { status: 200 });
}

async function deliver(env: Env, account: AccountId, hook: SlackHook, e: SlackEvent, received: number, retry: string | null): Promise<void> {
  const box = vault(env, account);
  const names = await box.slackNames(account, hook.bot, e.user, e.channel);
  const event = connectorEvent(e, { account, bot: hook.bot, connection: "slack", installer: hook.installer }, names, received);
  const triggered = (await env.NOTICES?.trigger?.(account, [event]).catch(() => null)) ?? null;
  for (const t of triggered ?? []) {
    if (t.privateNote) await box.slackNote(account, hook.bot, e.channel, e.user, e.thread, t.privateNote);
  }
  console.log(JSON.stringify({
    "event.name": "gateway.slack_event",
    "gateway.kind": e.kind,
    "gateway.retry": retry,
    "gateway.runs": triggered?.[0]?.runs ?? null,
    "gateway.delivered": triggered !== null,
    "gateway.ms": Date.now() - received,
  }));
}

async function installed(env: Env, url: URL): Promise<Response> {
  const [account, nonce] = (url.searchParams.get("state") ?? "").split(".");
  const code = url.searchParams.get("code");
  if (!account || !nonce || !ACCOUNT_ID.test(account)) return page("Slack was not connected", "This link is not one Bucky made. Connect Slack again from the bot's settings.");
  if (!code) return page("Slack was not connected", "Slack did not install the app. Connect Slack again from the bot's settings when you are ready.");
  const origin = env.SLACK_CALLBACK_ORIGIN ?? env.GATEWAY_ORIGIN ?? url.origin;
  const done = await vault(env, account as AccountId).slackInstalled(account as AccountId, nonce, code, origin);
  if ("error" in done) return page("Slack was not connected", done.error);
  await env.NOTICES?.connectionChanged?.(account as AccountId, done.bot, { id: "slack", provider: "slack", label: done.label }, "slack");
  const back = env.APP_ORIGIN ? `${env.APP_ORIGIN}/bots/${encodeURIComponent(done.bot)}/info?section=connections` : null;
  return back ? Response.redirect(back, 302) : page("Slack is connected", `The bot is in ${done.label}. Invite it to a channel to use it there.`);
}

async function selectGithub(env: Env, state: LinkState, owner: OwnerToken, installations: { id: number; label: string }[]) {
  const { account, bot } = state;
  const { login, count } = await vault(env, account).ownerGithubSet(account, owner, bot, installations);
  if (installations.length) {
    const route = env.DIRECTORY.prepare("INSERT OR IGNORE INTO routes (provider, external, account, grant_id) VALUES ('github', ?, ?, ?)");
    await env.DIRECTORY.batch(installations.map(({ id }) => route.bind(String(id), account, String(id))));
  }
  const label = githubLabel(login, count);
  await env.NOTICES?.connectionChanged?.(account, bot, { id: "github", provider: "github", label }, "github");
  await env.NOTICES?.ownerSignedIn?.(account, "github", login);
}

export const GITHUB_INSTALLED = "/hooks/github/installed";

/** GitHub's redirect after someone installed (or reconfigured) the App from a bot's settings. The installation joins the
 * account only once that person's own GitHub sign-in shows they can see it, and it is routed for its webhooks. */
export async function githubInstalled(env: Env, url: URL): Promise<Response> {
  const state = await readLinkState(env, url.searchParams.get("state") ?? "", Date.now());
  if (!state) return page("GitHub was not connected", "This link is not one Bucky made, or it expired. Connect GitHub again from the bot's settings.");
  if (url.searchParams.get("setup_action") === "request") {
    return page("Waiting for an organization owner", "GitHub sent your request to install the App to the organization's owners. Connect GitHub again from the bot's settings once they approve it.");
  }
  const installation = Number(url.searchParams.get("installation_id"));
  const code = url.searchParams.get("code");
  if (!Number.isSafeInteger(installation) || installation <= 0 || !code) {
    return page("GitHub was not connected", "GitHub did not finish the install. Connect GitHub again from the bot's settings.");
  }
  const owned = await installationOwned(env, code, installation).catch((e: unknown) => ({ error: e instanceof Error ? e.message : String(e) }));
  if ("error" in owned) return page("GitHub was not connected", owned.error);
  await selectGithub(env, state, owned.owner, [{ id: installation, label: owned.label }]);
  console.log(JSON.stringify({ "event.name": "gateway.github_linked", "gateway.ok": true }));
  const back = env.APP_ORIGIN ? `${env.APP_ORIGIN}/bots/${encodeURIComponent(state.bot)}/info?section=connections&github=${installation}` : null;
  return back ? Response.redirect(back, 302) : page("GitHub is connected", `${owned.label} is linked. Pick the bot's repositories in its settings.`);
}

export async function githubSignedIn(env: Env, url: URL): Promise<Response> {
  const state = await readOwnerState(env, url.searchParams.get("state") ?? "", Date.now());
  if (!state) return page("GitHub was not signed in", "This link is not one Bucky made, or it expired. Sign in again from the bot's settings.");
  const code = url.searchParams.get("code");
  if (!code) return page("GitHub was not signed in", "GitHub did not finish. Sign in again from the bot's settings when you are ready.");
  const owner = await ownerToken(env, code, Date.now());
  if ("error" in owner) return page("GitHub was not signed in", owner.error);
  const installations = await userInstallations(env, owner).catch(() => null);
  if (!installations) return page("GitHub was not signed in", "Could not verify this account’s installations. Try signing in again.");
  await selectGithub(env, state, owner, installations);
  const back = env.APP_ORIGIN ? `${env.APP_ORIGIN}/bots/${encodeURIComponent(state.bot)}/info?section=connections` : null;
  return back ? Response.redirect(back, 302) : page("Signed in to GitHub", `Connected as ${owner.login}.`);
}

/** Google's redirect after consent: the grant joins the account the signed state names, and the owner goes back to the
 * bot's settings to pick what it may use. */
export async function googleConnected(env: Env, url: URL): Promise<Response> {
  const state = await readGoogleState(env, url.searchParams.get("state") ?? "", Date.now());
  if (!state) return page("Google was not connected", "This link is not one Bucky made, or it expired. Connect Google again from the bot's settings.");
  const code = url.searchParams.get("code");
  if (!code) return page("Google was not connected", "Google did not finish. Connect Google again from the bot's settings when you are ready.");
  const grant = await exchangeCode(env, env.GATEWAY_ORIGIN ?? url.origin, code);
  if ("error" in grant) return page("Google was not connected", grant.error);
  await vault(env, state.account).googleLinked(state.account, grant);
  await env.DIRECTORY.prepare("INSERT OR IGNORE INTO routes (provider, external, account, grant_id) VALUES ('google', ?, ?, ?)")
    .bind(grant.email.toLowerCase(), state.account, grant.subject)
    .run();
  console.log(JSON.stringify({ "event.name": "gateway.google_linked", "gateway.products": grant.products.join(",") }));
  const back = env.APP_ORIGIN ? `${env.APP_ORIGIN}/bots/${encodeURIComponent(state.bot)}/info?section=connections&google=${encodeURIComponent(grant.subject)}` : null;
  return back ? Response.redirect(back, 302) : page("Google is connected", `${grant.email} is linked with ${grant.products.map((p) => PRODUCT_NAMES[p]).join(", ")}.`);
}

/** A Gmail watch's Pub/Sub push: Google's OIDC token checked, then answered at once, and under `waitUntil` each account
 * that routed the mailbox reads its new mail and hands it to its Desk. */
export async function googlePushed(env: Env, request: Request, ctx: ExecutionContext): Promise<Response> {
  const received = Date.now();
  if (!(await verifyPush(env, request.headers.get("authorization"), received))) return new Response(null, { status: 401 });
  const pushed = pushedMail(await request.text());
  if (!pushed) return new Response(null, { status: 204 });
  ctx.waitUntil(googleDelivered(env, pushed.mailbox, pushed.historyId, received));
  return new Response(null, { status: 204 });
}

export async function googleDelivered(env: Env, mailbox: string, historyId: string, received: number): Promise<{ bots: number }> {
  const routed = await env.DIRECTORY.prepare("SELECT account FROM routes WHERE provider = 'google' AND external = ?").bind(mailbox).all<{ account: string }>();
  let bots = 0;
  for (const { account } of routed.results) {
    const events = await vault(env, account as AccountId).googleMailArrived(account as AccountId, mailbox, historyId);
    if (events.length === 0) continue;
    const triggered = (await env.NOTICES?.trigger?.(account as AccountId, events).catch(() => null)) ?? null;
    bots += events.length;
    console.log(JSON.stringify({
      "event.name": "gateway.google_event",
      "gateway.kind": "google.mail",
      "gateway.bots": events.length,
      "gateway.runs": triggered?.reduce((n, t) => n + t.runs, 0) ?? null,
      "gateway.delivered": triggered !== null,
      "gateway.ms": Date.now() - received,
    }));
  }
  return { bots };
}

function page(title: string, text: string): Response {
  const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
  return new Response(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>` +
      `<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1.5rem;line-height:1.5"><h1 style="font-size:1.4rem">${esc(title)}</h1><p>${esc(text)}</p></body>`,
    { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
  );
}

/** A GitHub webhook, already verified by the relay, to each account that routed its installation and, there, to each bot
 * whose connection grants the repository. An account with no such bot hears nothing of it. */
export async function githubDelivered(env: Env, name: string, delivery: string, body: string, received: number): Promise<{ bots: number }> {
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    return { bots: 0 };
  }
  const pull = payload as { sender?: { type?: string }; action?: string } | null;
  const closing = name === "pull_request" && pull?.action === "closed";
  const happening = githubHappening(name, payload, closing);
  const signal = codingSignal(name, payload, delivery);
  const installation = happening?.installation ?? signal?.installation;
  if (!installation) return { bots: 0 };
  const routed = await env.DIRECTORY.prepare("SELECT account FROM routes WHERE provider = 'github' AND external = ?")
    .bind(String(installation))
    .all<{ account: string }>();
  let bots = 0;
  for (const { account } of routed.results) {
    if (signal) await vault(env, account as AccountId).codingSignal(signal);
    if (!happening) continue;
    const { owners, bots: audience } = await vault(env, account as AccountId).githubAudience(account as AccountId, happening.installation, happening.repoId);
    if (audience.length === 0) continue;
    if (closing) {
      await vault(env, account as AccountId).finishCodingSetup(account as AccountId, happening.installation, happening.repoId, Number(happening.fields.number), happening.fields.merged === "yes");
      if (pull.sender?.type === "Bot") continue;
    }
    const events = audience.map((bot: BotId): ConnectorEvent => ({
      id: delivery,
      kind: happening.kind,
      bot,
      connection: "github",
      actor: { id: happening.actor, name: happening.actor, isOwner: owners?.[bot]?.toLowerCase() === happening.actor.toLowerCase() },
      place: happening.place,
      source: happening.source,
      text: happening.text,
      fields: happening.fields,
      reply: null,
      at: received,
    }));
    const triggered = (await env.NOTICES?.trigger?.(account as AccountId, events).catch(() => null)) ?? null;
    bots += events.length;
    console.log(JSON.stringify({
      "event.name": "gateway.github_event",
      "gateway.kind": happening.kind,
      "gateway.action": happening.fields.action,
      "gateway.bots": events.length,
      "gateway.runs": triggered?.reduce((n, t) => n + t.runs, 0) ?? null,
      "gateway.delivered": triggered !== null,
      "gateway.ms": Date.now() - received,
    }));
  }
  return { bots };
}
