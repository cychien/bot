// One per account: the only store of the account's secret values and the only writer of its bots' epochs, so one call
// answers both "is this token live?" and "which credential does this bot run on?". Plaintext leaves only through
// `lendModel`, to the gateway Worker that called.
import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";
import { accountId, BOT_ID, type AccountId, type BotId } from "./identity";
import {
  CHATGPT_CLIENT_ID,
  CHATGPT_DEVICE_URL,
  DEFAULT_BOT,
  LEND_MS,
  MODEL_PROVIDERS,
  OPENAI_AUTH,
  REFRESH_AHEAD_MS,
  chatgptTokens,
  jwtClaims,
  labelOf,
  type ModelCredential,
  type ModelLoginKind,
  type ModelLoginState,
  type ModelLoginView,
  type ModelProvider,
  type ModelSecret,
  type ModelSettings,
  type SignInAnswer,
} from "./modelauth";
import { kek, seal, unseal } from "./seal";
import { randomToken } from "./util";
import { slackCall } from "./connectors/slack";
import type { SlackLinkView } from "./connector";
import { type SlackHook, SlackStore } from "./connectors/slackstore";
import { installationRepos, type GithubScope } from "./connectors/github";
import { type GithubConnectionView, type GithubLinkView, GithubStore, type RepoPick } from "./connectors/githubstore";
import { type GoogleGrant, type GoogleProduct, mintAccess, PRODUCT_NAMES } from "./connectors/google";
import { type GoogleConnectionView, type GoogleLinkView, GoogleStore } from "./connectors/googlestore";

export interface Lent {
  value: ModelCredential;
  until: number;
  state: ModelLoginState;
}

export type NotLent = { refused: "stale" | "none" | "broken"; message: string };

const DEVICE_PENDING = "deviceauth_authorization_pending";
const DEVICE_TTL_MS = 15 * 60_000;

type LoginRow = { id: string; provider: ModelProvider; kind: ModelLoginView["kind"]; label: string; sealed: string; state: ModelLoginState; created_at: number };

const view = (row: LoginRow): ModelLoginView => ({ id: row.id, provider: row.provider, kind: row.kind, label: row.label, state: row.state, createdAt: row.created_at });

export class Vault extends DurableObject<Env> {
  private refreshing = new Map<string, Promise<Lent | NotLent>>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    sql.exec("CREATE TABLE IF NOT EXISTS bots (bot TEXT PRIMARY KEY, epoch INTEGER NOT NULL, ended_at INTEGER)");
    sql.exec(
      `CREATE TABLE IF NOT EXISTS model_logins (id TEXT PRIMARY KEY, provider TEXT NOT NULL, kind TEXT NOT NULL, label TEXT NOT NULL,
         sealed TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'ok', expires_at INTEGER, created_at INTEGER NOT NULL)`,
    );
    sql.exec("CREATE TABLE IF NOT EXISTS model_use (bot TEXT NOT NULL, provider TEXT NOT NULL, login TEXT NOT NULL, PRIMARY KEY (bot, provider))");
    sql.exec("CREATE TABLE IF NOT EXISTS model_pending (id TEXT PRIMARY KEY, sealed TEXT NOT NULL, expires_at INTEGER NOT NULL)");
  }

  async epochs(): Promise<Record<string, number>> {
    const rows = this.ctx.storage.sql.exec<{ bot: string; epoch: number }>("SELECT bot, epoch FROM bots WHERE ended_at IS NULL");
    return Object.fromEntries(rows.toArray().map(({ bot, epoch }) => [bot, epoch]));
  }

  async raiseEpoch(bot: BotId, maxBots: number): Promise<{ epoch: number } | { error: "bot_limit"; message: string }> {
    if (!BOT_ID.test(bot) || !Number.isSafeInteger(maxBots) || maxBots < 1) throw new Error("Invalid bot or plan limit");
    const row = this.ctx.storage.sql.exec<{ epoch: number }>(
      `INSERT INTO bots (bot, epoch)
       SELECT ?, 1 WHERE EXISTS (SELECT 1 FROM bots WHERE bot = ? AND ended_at IS NULL)
          OR (SELECT COUNT(*) FROM bots WHERE ended_at IS NULL) < ?
       ON CONFLICT(bot) DO UPDATE SET epoch = epoch + 1, ended_at = NULL RETURNING epoch`,
      bot, bot, maxBots,
    ).toArray()[0];
    return row ?? { error: "bot_limit" as const, message: `This plan allows ${maxBots} ${maxBots === 1 ? "bot" : "bots"}.` };
  }

  async endBot(bot: BotId, account?: AccountId): Promise<void> {
    this.ctx.storage.sql.exec("UPDATE bots SET ended_at = ? WHERE bot = ? AND ended_at IS NULL", Date.now(), bot);
    if (account) await this.slack(account).detach(bot, Date.now());
    this.github().detach(bot);
    if (account) this.google(account).detach(bot);
  }

  async slackLinks(account: AccountId): Promise<SlackLinkView[]> {
    return this.slack(account).links();
  }

  async slackLink(account: AccountId, refresh: string): Promise<SlackLinkView | { error: string }> {
    return this.slack(account).link(refresh, Date.now());
  }

  async slackAttach(account: AccountId, bot: BotId, name: string, team: string, origin: string): Promise<{ url: string } | { error: string }> {
    return this.slack(account).attach(bot, name, team, origin, Date.now());
  }

  async slackInstalled(account: AccountId, nonce: string, code: string, origin: string): Promise<{ bot: BotId; label: string } | { error: string }> {
    return this.slack(account).installed(nonce, code, origin);
  }

  async slackHook(account: AccountId, hook: string): Promise<SlackHook | null> {
    return this.slack(account).hook(hook);
  }

  async slackNames(account: AccountId, bot: BotId, user: string, channel: string): Promise<{ user: string; channel: string }> {
    return this.slack(account).names(bot, user, channel);
  }

  async slackNote(account: AccountId, bot: BotId, channel: string, user: string, thread: string | null, text: string): Promise<boolean> {
    return this.slack(account).note(bot, channel, user, thread, text);
  }

  async slackReply(account: AccountId, bot: BotId, ref: string, text: string, handle: string | null): Promise<{ handle: string } | { error: string }> {
    return this.slack(account).reply(bot, ref, text, handle);
  }

  async slackDetach(account: AccountId, bot: BotId): Promise<{ ok: true } | { error: string }> {
    return this.slack(account).detach(bot, Date.now());
  }

  async githubLinks(): Promise<GithubLinkView[]> {
    return this.github().links();
  }

  /** Called only after the person installing proved they can see `installation`. */
  async githubLinked(installation: number, label: string, installer: string): Promise<void> {
    this.github().link(installation, label, installer, Date.now());
  }

  async githubAudience(installation: number, repoId: number): Promise<{ installer: string | null; bots: BotId[] }> {
    return this.github().audience(installation, repoId);
  }

  async githubRepos(installation: number): Promise<{ id: number; slug: string; private: boolean }[] | { error: string }> {
    if (!this.github().linked(installation)) return { error: "Connect that GitHub account first." };
    return installationRepos(this.env, installation, Date.now());
  }

  async githubAttach(bot: BotId, installation: number, picks: RepoPick[]): Promise<GithubConnectionView | { error: string }> {
    if (!this.github().linked(installation)) return { error: "Connect that GitHub account first." };
    const installed = await installationRepos(this.env, installation, Date.now());
    if ("error" in installed) return installed;
    return this.github().attach(bot, installation, picks, installed, Date.now());
  }

  async githubConnection(bot: BotId): Promise<GithubConnectionView | null> {
    return this.github().connection(bot);
  }

  async githubScope(bot: BotId): Promise<GithubScope | null> {
    const found = this.github().connection(bot);
    return found && this.github().linked(found.installation) ? { installation: found.installation, repos: found.repos } : null;
  }

  async githubDetach(bot: BotId): Promise<{ ok: true }> {
    this.github().detach(bot);
    return { ok: true };
  }

  async googleLinks(account: AccountId): Promise<GoogleLinkView[]> {
    return this.google(account).links();
  }

  async googleLinked(account: AccountId, grant: GoogleGrant): Promise<void> {
    await this.google(account).link(grant.subject, grant.email, grant.products, grant.refreshToken, Date.now());
    this.googleAccessCache.delete(grant.subject);
  }

  async googleAttach(account: AccountId, bot: BotId, subject: string, products: GoogleProduct[]): Promise<GoogleConnectionView | { error: string }> {
    return this.google(account).attach(bot, subject, products, Date.now());
  }

  async googleConnection(account: AccountId, bot: BotId): Promise<GoogleConnectionView | null> {
    return this.google(account).connection(bot);
  }

  async googleDetach(account: AccountId, bot: BotId): Promise<{ ok: true }> {
    this.google(account).detach(bot);
    return { ok: true };
  }

  /** An access token for `bot`'s use of `product`, minted from its link's sealed refresh token and kept here until a
   * minute before it expires; or why the bot may not use it. */
  async googleAccess(account: AccountId, bot: BotId, product: GoogleProduct): Promise<{ token: string } | { error: string }> {
    const store = this.google(account);
    const connection = store.connection(bot);
    if (!connection) return { error: `This bot has no Google connector. The owner adds one in its settings to give it ${PRODUCT_NAMES[product]}.` };
    if (!connection.products.includes(product)) return { error: `This bot's Google connector does not include ${PRODUCT_NAMES[product]}. The owner adds it in its settings.` };
    const now = Date.now();
    const cached = this.googleAccessCache.get(connection.subject);
    if (cached && cached.expiresAt - 60_000 > now) return { token: cached.token };
    const refresh = await store.refreshToken(connection.subject);
    if (!refresh) return { error: "This bot's Google account is no longer connected." };
    const minted = await mintAccess(this.env, refresh, now);
    if ("error" in minted) return { error: minted.error };
    this.googleAccessCache.set(connection.subject, minted);
    return { token: minted.token };
  }

  /** Forgets a cached access token Google refused. */
  async googleRefused(account: AccountId, bot: BotId): Promise<void> {
    const connection = this.google(account).connection(bot);
    if (connection) this.googleAccessCache.delete(connection.subject);
  }

  private readonly googleAccessCache = new Map<string, { token: string; expiresAt: number }>();

  private google(account: AccountId): GoogleStore {
    return new GoogleStore(this.ctx.storage.sql, () => kek(this.env), account);
  }

  private github(): GithubStore {
    return new GithubStore(this.ctx.storage.sql);
  }

  private slack(account: AccountId): SlackStore {
    return new SlackStore(this.ctx.storage.sql, () => kek(this.env), slackCall(fetch, this.env.SLACK_API), () => account);
  }

  async modelSettings(): Promise<ModelSettings> {
    const sql = this.ctx.storage.sql;
    const logins = sql.exec<LoginRow>("SELECT * FROM model_logins ORDER BY created_at").toArray().map(view);
    const defaults: ModelSettings["defaults"] = {};
    const bots: ModelSettings["bots"] = {};
    for (const { bot, provider, login } of sql.exec<{ bot: string; provider: ModelProvider; login: string }>("SELECT * FROM model_use").toArray()) {
      if (bot === DEFAULT_BOT) defaults[provider] = login;
      else (bots[bot] ??= {})[provider] = login;
    }
    return { logins, defaults, bots };
  }

  /** Seals and keeps a login. The first login of a provider becomes the account's default for it. */
  async putModelLogin(account: AccountId, secret: ModelSecret, label: string): Promise<ModelLoginView> {
    const id = randomToken("ml_", 12);
    const now = Date.now();
    const sealed = await seal(await kek(this.env), where(account, id), JSON.stringify(secret));
    const expires = secret.kind === "subscription" && secret.provider === "openai" ? secret.expiresAt : null;
    const sql = this.ctx.storage.sql;
    sql.exec(
      "INSERT INTO model_logins (id, provider, kind, label, sealed, state, expires_at, created_at) VALUES (?, ?, ?, ?, ?, 'ok', ?, ?)",
      id, secret.provider, secret.kind, label.slice(0, 80), sealed, expires, now,
    );
    sql.exec("INSERT OR IGNORE INTO model_use (bot, provider, login) VALUES (?, ?, ?)", DEFAULT_BOT, secret.provider, id);
    return view(sql.exec<LoginRow>("SELECT * FROM model_logins WHERE id = ?", id).one());
  }

  /** Forgets a login; every bot that ran on it falls back to the default, and the default to the provider's newest login. */
  async removeModelLogin(id: string): Promise<boolean> {
    const sql = this.ctx.storage.sql;
    const row = sql.exec<{ provider: ModelProvider }>("SELECT provider FROM model_logins WHERE id = ?", id).toArray()[0];
    if (!row) return false;
    sql.exec("DELETE FROM model_logins WHERE id = ?", id);
    sql.exec("DELETE FROM model_use WHERE login = ?", id);
    const next = sql.exec<{ id: string }>("SELECT id FROM model_logins WHERE provider = ? ORDER BY created_at DESC LIMIT 1", row.provider).toArray()[0];
    if (next) sql.exec("INSERT OR IGNORE INTO model_use (bot, provider, login) VALUES (?, ?, ?)", DEFAULT_BOT, row.provider, next.id);
    return true;
  }

  /** Which login a bot (or `*`, every bot without its own pick) runs a provider on; null clears a bot's own pick. */
  async useModelLogin(bot: BotId | typeof DEFAULT_BOT, provider: ModelProvider, login: string | null): Promise<{ ok: true } | { error: string }> {
    if (bot !== DEFAULT_BOT && !BOT_ID.test(bot)) return { error: "No such bot." };
    if (!MODEL_PROVIDERS.includes(provider)) return { error: "No such model provider." };
    const sql = this.ctx.storage.sql;
    if (login === null) {
      if (bot === DEFAULT_BOT) return { error: "Every account keeps a default sign-in per provider; pick another instead." };
      sql.exec("DELETE FROM model_use WHERE bot = ? AND provider = ?", bot, provider);
      return { ok: true };
    }
    const row = sql.exec<{ provider: string }>("SELECT provider FROM model_logins WHERE id = ?", login).toArray()[0];
    if (!row) return { error: "No such sign-in." };
    if (row.provider !== provider) return { error: `That sign-in is not for ${provider}.` };
    sql.exec("INSERT INTO model_use (bot, provider, login) VALUES (?, ?, ?) ON CONFLICT(bot, provider) DO UPDATE SET login = excluded.login", bot, provider, login);
    return { ok: true };
  }

  async markModelLogin(id: string, state: ModelLoginState): Promise<void> {
    this.ctx.storage.sql.exec("UPDATE model_logins SET state = ? WHERE id = ?", state, id);
  }

  /** The kind of login a bot runs each provider on, with no secret: what its machine's placeholders must look like. */
  async modelKinds(bot: BotId): Promise<Partial<Record<ModelProvider, ModelLoginKind>>> {
    const kinds: Partial<Record<ModelProvider, ModelLoginKind>> = {};
    for (const provider of MODEL_PROVIDERS) {
      const row = this.loginFor(bot, provider);
      if (row) kinds[provider] = row.kind;
    }
    return kinds;
  }

  /** Who a bot's ChatGPT sign-in is, without its tokens: the account id routes a request and the plan type shapes what
   * Codex offers, and neither is a secret. Null when the bot runs OpenAI on anything else. */
  async chatgptIdentity(account: AccountId, bot: BotId): Promise<{ accountId: string; planType: string | null } | null> {
    const row = this.loginFor(bot, "openai");
    if (!row || row.kind !== "subscription") return null;
    try {
      const secret = JSON.parse(await unseal(await kek(this.env), where(account, row.id), row.sealed)) as ModelSecret;
      if (!("accountId" in secret)) return null;
      const plan = (jwtClaims(secret.accessToken)["https://api.openai.com/auth"] as { chatgpt_plan_type?: unknown } | undefined)?.chatgpt_plan_type;
      return { accountId: secret.accountId, planType: typeof plan === "string" ? plan : null };
    } catch {
      return null;
    }
  }

  /** The credential a live bot runs `provider` on. `epoch` is the token's, checked here at the source, so a revoked
   * token gets nothing however warm the caller's caches are; null only for the founder's legacy tokens, which the
   * founder Ledger already checked. A ChatGPT sign-in near expiry is refreshed first, and its rotated refresh token
   * stored before the answer, so one refresh token is never spent twice. */
  async lendModel(account: AccountId, bot: BotId, epoch: number | null, provider: ModelProvider): Promise<Lent | NotLent> {
    const sql = this.ctx.storage.sql;
    if (epoch !== null) {
      const live = sql.exec<{ epoch: number }>("SELECT epoch FROM bots WHERE bot = ? AND ended_at IS NULL", bot).toArray()[0];
      if (live?.epoch !== epoch) return { refused: "stale", message: "This bot token was replaced or revoked." };
    }
    const row = this.loginFor(bot, provider);
    if (!row) return { refused: "none", message: `No ${provider === "anthropic" ? "Claude" : "OpenAI"} sign-in for this bot. Sign in from the app's account settings.` };
    let secret: ModelSecret;
    try {
      secret = JSON.parse(await unseal(await kek(this.env), where(account, row.id), row.sealed)) as ModelSecret;
    } catch {
      return { refused: "broken", message: "This sign-in can no longer be read. Sign in again from the app." };
    }
    if (secret.provider === "openai" && secret.kind === "subscription" && secret.expiresAt - REFRESH_AHEAD_MS <= Date.now()) {
      let pending = this.refreshing.get(row.id);
      if (!pending) {
        pending = this.refreshChatgpt(account, row, secret).finally(() => this.refreshing.delete(row.id));
        this.refreshing.set(row.id, pending);
      }
      return pending;
    }
    return { value: { ...secret, login: row.id }, until: lendUntil(secret), state: row.state };
  }

  /** Starts ChatGPT's device-code sign-in: the code and page to show the person, and a handle to poll with. */
  async chatgptStart(account: AccountId): Promise<SignInAnswer> {
    const answer = await openaiJson(`${OPENAI_AUTH}/api/accounts/deviceauth/usercode`, { client_id: CHATGPT_CLIENT_ID });
    if (!answer.ok) return { error: "ChatGPT sign-in did not start. Try again in a moment." };
    const { device_auth_id: device, user_code: code, interval } = answer.body as { device_auth_id?: unknown; user_code?: unknown; interval?: unknown };
    if (typeof device !== "string" || typeof code !== "string") return { error: "ChatGPT answered sign-in in a shape this gateway does not know." };
    const id = randomToken("mp_", 12);
    const sealed = await seal(await kek(this.env), `${account}:model_pending:${id}`, JSON.stringify({ device, code }));
    this.ctx.storage.sql.exec("DELETE FROM model_pending WHERE expires_at < ?", Date.now());
    this.ctx.storage.sql.exec("INSERT INTO model_pending (id, sealed, expires_at) VALUES (?, ?, ?)", id, sealed, Date.now() + DEVICE_TTL_MS);
    return { pending: { code, url: CHATGPT_DEVICE_URL, poll: id, interval: Math.max(1, Number(interval) || 5) } };
  }

  /** One poll of a device-code sign-in: still waiting, the new login, or why it failed. */
  async chatgptFinish(account: AccountId, poll: string): Promise<SignInAnswer> {
    const sql = this.ctx.storage.sql;
    const row = sql.exec<{ sealed: string; expires_at: number }>("SELECT sealed, expires_at FROM model_pending WHERE id = ?", poll).toArray()[0];
    if (!row || row.expires_at < Date.now()) return { error: "This sign-in expired. Start again." };
    const { device, code } = JSON.parse(await unseal(await kek(this.env), `${account}:model_pending:${poll}`, row.sealed)) as { device: string; code: string };
    const asked = await openaiJson(`${OPENAI_AUTH}/api/accounts/deviceauth/token`, { device_auth_id: device, user_code: code });
    if (!asked.ok) {
      const error = (asked.body as { error?: { code?: unknown } }).error;
      if (error?.code === DEVICE_PENDING) return { waiting: true };
      sql.exec("DELETE FROM model_pending WHERE id = ?", poll);
      return { error: "ChatGPT did not approve this sign-in. Start again." };
    }
    const { authorization_code: authCode, code_verifier: verifier } = asked.body as { authorization_code?: unknown; code_verifier?: unknown };
    if (typeof authCode !== "string" || typeof verifier !== "string") return { error: "ChatGPT answered sign-in in a shape this gateway does not know." };
    const exchanged = await openaiForm(`${OPENAI_AUTH}/oauth/token`, {
      grant_type: "authorization_code",
      code: authCode,
      redirect_uri: `${OPENAI_AUTH}/deviceauth/callback`,
      client_id: CHATGPT_CLIENT_ID,
      code_verifier: verifier,
    });
    sql.exec("DELETE FROM model_pending WHERE id = ?", poll);
    const tokens = exchanged.ok ? chatgptTokens(exchanged.body) : null;
    if (!tokens) return { error: "ChatGPT signed in but gave no usable token. Start again." };
    const secret: ModelSecret = { provider: "openai", kind: "subscription", accessToken: tokens.accessToken, refreshToken: tokens.refreshToken, accountId: tokens.accountId, expiresAt: tokens.expiresAt };
    return this.putModelLogin(account, secret, labelOf(secret, tokens.email));
  }

  private loginFor(bot: BotId, provider: ModelProvider): LoginRow | undefined {
    return this.ctx.storage.sql
      .exec<LoginRow>(
        `SELECT l.* FROM model_use u JOIN model_logins l ON l.id = u.login
         WHERE u.provider = ? AND u.bot IN (?, ?) ORDER BY u.bot = ? LIMIT 1`,
        provider, bot, DEFAULT_BOT, DEFAULT_BOT,
      )
      .toArray()[0];
  }

  private async refreshChatgpt(account: AccountId, row: LoginRow, secret: Extract<ModelSecret, { accessToken: string }>): Promise<Lent | NotLent> {
    const answer = await openaiJson(`${OPENAI_AUTH}/oauth/token`, {
      client_id: CHATGPT_CLIENT_ID,
      grant_type: "refresh_token",
      refresh_token: secret.refreshToken,
      scope: "openid profile email",
    });
    const tokens = answer.ok ? chatgptTokens(answer.body, secret) : null;
    if (!tokens) {
      this.ctx.storage.sql.exec("UPDATE model_logins SET state = 'expired' WHERE id = ?", row.id);
      return { refused: "none", message: "The ChatGPT sign-in expired. Sign in again from the app's account settings." };
    }
    const next: ModelSecret = { ...secret, accessToken: tokens.accessToken, refreshToken: tokens.refreshToken, expiresAt: tokens.expiresAt };
    const sealed = await seal(await kek(this.env), where(account, row.id), JSON.stringify(next));
    this.ctx.storage.sql.exec("UPDATE model_logins SET sealed = ?, expires_at = ?, state = 'ok' WHERE id = ?", sealed, next.expiresAt, row.id);
    return { value: { ...next, login: row.id }, until: lendUntil(next), state: "ok" };
  }
}

function where(account: AccountId, id: string): string {
  return `${account}:model_logins:${id}`;
}

function lendUntil(secret: ModelSecret): number {
  const now = Date.now();
  return secret.provider === "openai" && secret.kind === "subscription" ? Math.min(now + LEND_MS, secret.expiresAt - REFRESH_AHEAD_MS) : now + LEND_MS;
}

async function openaiJson(url: string, body: Record<string, string>): Promise<{ ok: boolean; body: Record<string, unknown> }> {
  return openai(url, { "content-type": "application/json" }, JSON.stringify(body));
}

async function openaiForm(url: string, body: Record<string, string>): Promise<{ ok: boolean; body: Record<string, unknown> }> {
  return openai(url, { "content-type": "application/x-www-form-urlencoded" }, new URLSearchParams(body).toString());
}

async function openai(url: string, headers: Record<string, string>, body: string): Promise<{ ok: boolean; body: Record<string, unknown> }> {
  try {
    const response = await fetch(url, { method: "POST", headers, body, signal: AbortSignal.timeout(15_000) });
    return { ok: response.ok, body: ((await response.json().catch(() => ({}))) ?? {}) as Record<string, unknown> };
  } catch {
    return { ok: false, body: {} };
  }
}

export function vault(env: Env, account: AccountId) {
  return env.VAULT.getByName(accountId(account));
}
