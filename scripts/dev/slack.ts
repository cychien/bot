import { env as bindings } from "cloudflare:workers";
import { SLACK_API, connectorEvent, slackEvent } from "../../services/gateway/src/connectors/slack";
import type { Env } from "../../services/gateway/src/env";
import { BOT_ID, sessionAccount, type AccountId, type BotId } from "../../services/gateway/src/identity";
import { ledger } from "../../services/gateway/src/ledger";
import { Vault as GatewayVault } from "../../services/gateway/src/vault";

const TEAM = "TBUCKYLOCAL";
const CONFIG = "bucky-local-config";
const BOT = "bucky-local-bot";
const REFRESH = "xoxe-bucky-local";
const CLIENT = "bucky-local-client";

export function simulatedSlack(url: string, init?: RequestInit): Response | null {
  if (!url.startsWith(SLACK_API + "/") || !(init?.body instanceof URLSearchParams)) return null;
  const method = url.slice(SLACK_API.length + 1);
  const params = init.body;
  const auth = new Headers(init.headers).get("authorization");
  const ok = (data: object) => Response.json({ ok: true, ...data });
  if (method === "tooling.tokens.rotate" && params.get("refresh_token") === REFRESH) {
    return ok({ token: CONFIG, refresh_token: REFRESH, team_id: TEAM });
  }
  if (method === "oauth.v2.access" && params.get("client_id") === CLIENT) {
    if (params.get("code") !== "local") return Response.json({ ok: false, error: "invalid_code" });
    return ok({ access_token: BOT, team: { name: "Simulated Slack (dev)" }, bot_user_id: "UBOT", authed_user: { id: "UOWNER" } });
  }
  if (auth === "Bearer " + CONFIG) {
    if (method === "apps.manifest.delete") return ok({});
    if (method === "apps.manifest.create") return ok({
      app_id: crypto.randomUUID(),
      credentials: { client_id: CLIENT, client_secret: crypto.randomUUID(), signing_secret: crypto.randomUUID() },
      oauth_authorize_url: new URL("/hooks/slack/installed?code=local", (bindings as Env).GATEWAY_ORIGIN).href,
    });
  } else if (auth !== "Bearer " + BOT) return null;
  return Response.json({ ok: false, error: "simulated_workspace" });
}

export class Vault extends GatewayVault {
  override async slackLinks(account: AccountId) {
    return (await super.slackLinks(account)).filter((link) => link.team !== TEAM);
  }

  async hasSimulatedSlack(account: AccountId, bot: BotId): Promise<boolean> {
    if (!(await super.slackLinks(account)).some((link) => link.team === TEAM)) return false;
    const row = this.ctx.storage.sql.exec<{ hook: string }>("SELECT hook FROM slack_connections WHERE bot = ? AND team = ? AND state = 'ok'", bot, TEAM).toArray()[0];
    return !!row && (await this.slackHook(account, row.hook))?.bot === bot;
  }
}

export async function simulateMessage(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST" || new URL(request.url).hostname !== "127.0.0.1" || request.headers.has("cf-ray") ||
      request.headers.get("origin") !== env.APP_ORIGIN || request.headers.get("content-type") !== "application/json") {
    return new Response(null, { status: 404 });
  }
  const token = /(?:^|;\s*)__Host-session=([^;]+)/.exec(request.headers.get("cookie") ?? "")?.[1];
  const account = sessionAccount(token);
  if (!account || !token || !(await ledger(env, account).clientSession(token))) return new Response(null, { status: 401 });
  const input = await request.json<Record<string, unknown>>().catch(() => null);
  if (!input || typeof input.bot !== "string" || !BOT_ID.test(input.bot) || typeof input.text !== "string" ||
      !input.text.trim() || input.text.length > 4000 || typeof input.channel !== "string" || !/^[a-z0-9_-]{1,80}$/.test(input.channel)) {
    return new Response(null, { status: 400 });
  }
  const bot = input.bot as BotId;
  const box = (env.VAULT as DurableObjectNamespace<Vault>).getByName(account);
  if (!(await box.hasSimulatedSlack(account, bot))) return new Response(null, { status: 409 });
  const now = Date.now();
  const user = input.user === "Ben" ? "Ben" : "Ana";
  const event = slackEvent({
    type: "event_callback", event_id: "Ev" + crypto.randomUUID(),
    event: {
      type: "message", channel_type: "channel", channel: "CDEV_" + input.channel, user: "U" + user.toUpperCase(),
      ts: (now / 1000).toFixed(6), ...(input.thread === true ? { thread_ts: (now / 1000 - 1).toFixed(6) } : {}), text: input.text,
    },
  }, "UBOT")!;
  const message = connectorEvent(event, { account, bot, connection: "slack", installer: "UOWNER" }, { user, channel: input.channel }, now);
  const results = await env.NOTICES?.trigger?.(account, [{ ...message, reply: null }]);
  return results?.[0] ? Response.json({ runs: results[0].runs }) : new Response(null, { status: 503 });
}
