// An account's Slack links and its bots' Slack connections, kept in its Vault. Secrets are sealed under the KEK with
// the row they belong to, and every Slack call that needs one is made here, so no token leaves the Vault.
import type { SlackLinkView } from "../connector";
import type { AccountId, BotId } from "../identity";
import { seal, unseal } from "../seal";
import { randomToken } from "../util";
import { type ConfigTokens, type Installed, type MadeApp, type SlackCall, type SlackPlace, createApp, install, manifest, rotate } from "./slack";

/** What the hook route needs to verify and route one event; never leaves the gateway. */
export interface SlackHook {
  bot: BotId;
  state: "installing" | "ok";
  signingSecret: string;
  botUser: string;
  installer: string;
}

type ConnectionSecrets = Omit<MadeApp, "authorizeUrl"> & Partial<Installed>;

/** Rotate a configuration token this long before Slack expires it. */
const ROTATE_AHEAD_MS = 10 * 60_000;

export const SLACK_SCHEMA = [
  "CREATE TABLE IF NOT EXISTS slack_links (team TEXT PRIMARY KEY, label TEXT NOT NULL, sealed TEXT NOT NULL, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL)",
  `CREATE TABLE IF NOT EXISTS slack_connections (bot TEXT PRIMARY KEY, team TEXT NOT NULL, hook TEXT NOT NULL UNIQUE, nonce TEXT UNIQUE,
     state TEXT NOT NULL, label TEXT NOT NULL, sealed TEXT NOT NULL, created_at INTEGER NOT NULL)`,
];

export class SlackStore {
  private readonly sql: SqlStorage;
  private readonly key: () => Promise<CryptoKey>;
  private readonly call: SlackCall;
  private readonly account: () => AccountId;

  constructor(sql: SqlStorage, key: () => Promise<CryptoKey>, call: SlackCall, account: () => AccountId) {
    this.sql = sql;
    this.key = key;
    this.call = call;
    this.account = account;
    for (const statement of SLACK_SCHEMA) sql.exec(statement);
  }

  links(): SlackLinkView[] {
    return this.sql.exec("SELECT team, label, created_at FROM slack_links ORDER BY created_at").toArray().map((r) => ({ team: String(r.team), label: String(r.label), createdAt: Number(r.created_at) }));
  }

  /** Link a workspace from the refresh token of a configuration token: rotating it proves it and gives a fresh pair. */
  async link(refresh: string, now: number, replaceForBot?: BotId): Promise<SlackLinkView | { error: string }> {
    const current = replaceForBot === undefined ? null : this.row(replaceForBot);
    if (replaceForBot !== undefined && current?.state !== "ok") return { error: "This bot has no connected Slack workspace." };
    const tokens = await rotate(this.call, refresh.trim(), now);
    if ("error" in tokens) return tokens;
    if (current && tokens.team !== current.team) return { error: "Use a refresh token from the connected Slack workspace." };
    const label = String(this.sql.exec("SELECT label FROM slack_links WHERE team = ?", tokens.team).toArray()[0]?.label ?? `Slack workspace ${tokens.team}`);
    await this.keepTokens(tokens, label, now);
    return { team: tokens.team, label, createdAt: now };
  }

  /** Make the bot's own app in `team`, and the address the owner installs it at. A connection still installing is
   * replaced, its app deleted; one that is installed must be removed first. */
  async attach(bot: BotId, name: string, team: string, origin: string, now: number, app = false): Promise<{ url: string } | { error: string }> {
    const prior = this.row(bot);
    if (prior?.state === "ok") return { error: "This bot already has Slack. Remove it first." };
    const config = await this.configToken(team, now);
    if ("error" in config) return config;
    if (prior) await this.deleteApp(config.token, prior);
    const hook = randomToken("", 18);
    const nonce = randomToken("", 18);
    const made = await createApp(this.call, config.token, manifest(name, `${origin}/hooks/slack/${this.account()}/${hook}`, redirectUrl(origin)));
    if ("error" in made) return made;
    const { authorizeUrl, ...secrets } = made;
    const label = String(this.sql.exec("SELECT label FROM slack_links WHERE team = ?", team).one().label);
    this.sql.exec(
      `INSERT OR REPLACE INTO slack_connections (bot, team, hook, nonce, state, label, sealed, created_at) VALUES (?, ?, ?, ?, 'installing', ?, ?, ?)`,
      bot, team, hook, nonce, label, await this.seal(`slack_connections:${bot}`, secrets), now,
    );
    const url = new URL(authorizeUrl);
    url.searchParams.set("state", `${this.account()}.${nonce}${app ? ".app" : ""}`);
    url.searchParams.set("redirect_uri", redirectUrl(origin));
    return { url: url.href };
  }

  /** Slack's redirect back after the owner installed the app: the bot token, and who installed it (the owner). */
  async installed(nonce: string, code: string, origin: string): Promise<{ bot: BotId; label: string } | { error: string }> {
    const row = this.sql.exec("SELECT * FROM slack_connections WHERE nonce = ? AND state = 'installing'", nonce).toArray()[0];
    if (!row) return { error: "This Slack install was already finished or replaced. Connect again from the bot's settings." };
    const bot = String(row.bot) as BotId;
    const secrets = await this.open<ConnectionSecrets>(`slack_connections:${bot}`, String(row.sealed));
    const done = await install(this.call, secrets, code, redirectUrl(origin));
    if ("error" in done) return done;
    const label = done.team || String(row.label);
    this.sql.exec("UPDATE slack_connections SET state = 'ok', nonce = NULL, label = ?, sealed = ? WHERE bot = ?", label, await this.seal(`slack_connections:${bot}`, { ...secrets, ...done }), bot);
    if (done.team) this.sql.exec("UPDATE slack_links SET label = ? WHERE team = ?", done.team, row.team);
    return { bot, label };
  }

  async hook(hook: string): Promise<SlackHook | null> {
    const row = this.sql.exec("SELECT * FROM slack_connections WHERE hook = ?", hook).toArray()[0];
    if (!row) return null;
    const s = await this.open<ConnectionSecrets>(`slack_connections:${row.bot}`, String(row.sealed));
    return { bot: String(row.bot) as BotId, state: row.state as SlackHook["state"], signingSecret: s.signingSecret, botUser: s.botUser ?? "", installer: s.installer ?? "" };
  }

  /** The sender's and the channel's names, as people read them; their ids when Slack does not say. */
  async names(bot: BotId, user: string, channel: string): Promise<{ user: string; channel: string }> {
    const [u, c] = await Promise.all([this.send(bot, "users.info", { user }), this.send(bot, "conversations.info", { channel })]);
    const p = (u.user as { real_name?: string; name?: string; profile?: { display_name?: string } } | undefined) ?? {};
    return { user: p.profile?.display_name || p.real_name || p.name || user, channel: (c.channel as { name?: string } | undefined)?.name ?? channel };
  }

  /** A note only `user` sees, in the channel (and thread) they wrote in. */
  async note(bot: BotId, channel: string, user: string, thread: string | null, text: string): Promise<boolean> {
    const r = await this.send(bot, "chat.postEphemeral", { channel, user, text, ...(thread ? { thread_ts: thread } : {}) });
    return r.ok === true;
  }

  /** A run's reply in its event's thread: posted the first time, edited after, so the thread holds one message. */
  async reply(bot: BotId, ref: string, text: string, handle: string | null): Promise<{ handle: string } | { error: string }> {
    const place = JSON.parse(ref) as SlackPlace;
    const r = handle
      ? await this.send(bot, "chat.update", { channel: place.channel, ts: handle, text })
      : await this.send(bot, "chat.postMessage", { channel: place.channel, thread_ts: place.thread, text });
    if (r.ok !== true) return { error: String(r.error ?? "unknown_error") };
    return { handle: handle ?? String(r.ts) };
  }

  private async send(bot: BotId, method: string, params: Record<string, string>): Promise<Record<string, unknown>> {
    const row = this.row(bot);
    if (row?.state !== "ok") return { ok: false, error: "not_connected" };
    const s = await this.open<ConnectionSecrets>(`slack_connections:${bot}`, row.sealed);
    return this.call(method, s.botToken!, params);
  }

  /** Remove the bot's app from Slack and forget it. Safe to repeat. */
  async detach(bot: BotId, now: number): Promise<{ ok: true } | { error: string }> {
    const row = this.row(bot);
    if (!row) return { ok: true };
    const config = await this.configToken(row.team, now);
    if (!("error" in config)) await this.deleteApp(config.token, row);
    this.sql.exec("DELETE FROM slack_connections WHERE bot = ?", bot);
    return { ok: true };
  }

  private row(bot: BotId) {
    const r = this.sql.exec("SELECT * FROM slack_connections WHERE bot = ?", bot).toArray()[0];
    return r ? { bot, team: String(r.team), state: String(r.state), sealed: String(r.sealed) } : null;
  }

  private async deleteApp(configToken: string, row: { bot: BotId; sealed: string }): Promise<void> {
    const s = await this.open<ConnectionSecrets>(`slack_connections:${row.bot}`, row.sealed);
    const r = await this.call("apps.manifest.delete", configToken, { app_id: s.appId });
    console.log(JSON.stringify({ "event.name": "gateway.slack_app_deleted", "gateway.ok": r.ok === true, "gateway.error": r.error ?? null }));
  }

  private async configToken(team: string, now: number): Promise<ConfigTokens | { error: string }> {
    const row = this.sql.exec("SELECT * FROM slack_links WHERE team = ?", team).toArray()[0];
    if (!row) return { error: "Link this Slack workspace first." };
    const held = await this.open<ConfigTokens>(`slack_links:${team}`, String(row.sealed));
    if (Number(row.expires_at) - ROTATE_AHEAD_MS > now) return held;
    const fresh = await rotate(this.call, held.refresh, now);
    if ("error" in fresh) return { error: `${fresh.error} Link the workspace again with a new configuration token.` };
    await this.keepTokens(fresh, String(row.label), now);
    return fresh;
  }

  private async keepTokens(tokens: ConfigTokens, label: string, now: number): Promise<void> {
    this.sql.exec(
      `INSERT INTO slack_links (team, label, sealed, expires_at, created_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (team) DO UPDATE SET sealed = excluded.sealed, expires_at = excluded.expires_at`,
      tokens.team, label, await this.seal(`slack_links:${tokens.team}`, tokens), tokens.expires, now,
    );
  }

  private async seal(where: string, value: unknown): Promise<string> {
    return seal(await this.key(), `${this.account()}:${where}`, JSON.stringify(value));
  }

  private async open<T>(where: string, value: string): Promise<T> {
    return JSON.parse(await unseal(await this.key(), `${this.account()}:${where}`, value)) as T;
  }
}

export const redirectUrl = (origin: string) => `${origin}/hooks/slack/installed`;
