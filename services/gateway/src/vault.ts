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
  type MachineLogins,
  type ModelLoginState,
  type ModelLoginView,
  type ModelProvider,
  type ModelSecret,
  type ModelSettings,
  type SignInAnswer,
} from "./modelauth";
import { kek, seal, unseal } from "./seal";
import { randomToken } from "./util";
import { ConnectorStore } from "./connectors/api";
import type { Recipe, ConnectorEdit } from "./connectors/recipes";
import { slackCall } from "./connectors/slack";
import type { SlackLinkView } from "./connector";
import { type SlackHook, SlackStore } from "./connectors/slackstore";
import { CodingPulls, type CodingSignal, type Publication } from "./pulls";
import { gitAccess, installationRepos, refreshedOwner, type GithubScope, type InstalledRepo, type OwnerToken } from "./connectors/github";
import type { CodingRepository } from "./connector";
import { codingRepository } from "./coding";
import { github, repoName, connectionToken, expect, GitHubFailure } from "./github";
import { type GithubConnectionView, GithubStore, type RepoPick } from "./connectors/githubstore";
import {
  type CalendarEvent,
  giveBack,
  googleEndpoints,
  type GoogleGrant,
  type GoogleProduct,
  happened,
  hearsMail,
  inboxMail,
  MAIL_AT_ONCE,
  type MailMessage,
  mailHappening,
  mintAccess,
  MOST_MAIL,
  PRODUCT_NAMES,
  SOON_EVERY_MS,
  SOON_MS,
  soonHappening,
  WATCH_RENEW_LEFT_MS,
} from "./connectors/google";
import { type GoogleConnectionView, type GoogleLinkView, GoogleStore, type GoogleWatch } from "./connectors/googlestore";
import type { ConnectorEvent } from "./connector";

export interface Lent {
  value: ModelCredential;
  until: number;
  state: ModelLoginState;
}

export type NotLent = { refused: "stale" | "none" | "broken"; message: string };

const RECONNECT_CHATGPT: NotLent = { refused: "none", message: "The ChatGPT sign-in expired. Sign in again from Global settings > Model sign-ins." };
const REFRESH_UNAVAILABLE: NotLent = { refused: "broken", message: "ChatGPT sign-in could not be refreshed. Try again in a minute." };

const DEVICE_PENDING = "deviceauth_authorization_pending";
const DEVICE_TTL_MS = 15 * 60_000;
/** How long Bucky keeps a Google grant that the owner gave but put to no bot. */
const UNUSED_GRANT_MS = 24 * 3_600_000;

type LoginRow = { id: string; provider: ModelProvider; kind: ModelLoginView["kind"]; label: string; sealed: string; state: ModelLoginState; created_at: number };

const view = (row: LoginRow): ModelLoginView => ({ id: row.id, provider: row.provider, kind: row.kind, label: row.label, state: row.state, createdAt: row.created_at });

export class Vault extends DurableObject<Env> {
  private pulls: CodingPulls;
  private connectors: ConnectorStore;
  private refreshing = new Map<string, Promise<Lent | NotLent>>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    this.pulls = new CodingPulls(sql, env);
    this.connectors = new ConnectorStore(sql, env);
    sql.exec("CREATE TABLE IF NOT EXISTS bots (bot TEXT PRIMARY KEY, epoch INTEGER NOT NULL, ended_at INTEGER)");
    sql.exec(
      `CREATE TABLE IF NOT EXISTS model_logins (id TEXT PRIMARY KEY, provider TEXT NOT NULL, kind TEXT NOT NULL, label TEXT NOT NULL,
         sealed TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'ok', expires_at INTEGER, created_at INTEGER NOT NULL)`,
    );
    sql.exec("CREATE TABLE IF NOT EXISTS model_use (bot TEXT NOT NULL, provider TEXT NOT NULL, login TEXT NOT NULL, PRIMARY KEY (bot, provider))");
    sql.exec("CREATE TABLE IF NOT EXISTS model_recovery (login TEXT PRIMARY KEY, retry_at INTEGER, transient INTEGER NOT NULL DEFAULT 0)");
    if (!sql.exec("SELECT 1 FROM pragma_table_info('model_recovery') WHERE name = 'transient'").toArray().length) {
      sql.exec("ALTER TABLE model_recovery ADD COLUMN transient INTEGER NOT NULL DEFAULT 0");
    }
    sql.exec("CREATE TABLE IF NOT EXISTS model_pending (id TEXT PRIMARY KEY, sealed TEXT NOT NULL, expires_at INTEGER NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS coding_setup (repo INTEGER PRIMARY KEY, installation INTEGER, bot TEXT, slug TEXT, login TEXT, pr INTEGER, plan TEXT, expires INTEGER)");
    sql.exec("CREATE TABLE IF NOT EXISTS owner_signins (provider TEXT PRIMARY KEY, login TEXT NOT NULL, sealed TEXT NOT NULL, at INTEGER NOT NULL)");
  }

  private githubSignIn(login?: string | null) {
    const sql = this.ctx.storage.sql;
    type SignIn = { provider: string; login: string; sealed: string };
    return login
      ? sql.exec<SignIn>("SELECT provider, login, sealed FROM owner_signins WHERE provider IN ('github', ?) AND login = ? COLLATE NOCASE", "github:" + login.toLowerCase(), login).toArray()[0]
      : sql.exec<SignIn>("SELECT provider, login, sealed FROM owner_signins WHERE provider = 'github'").toArray()[0];
  }

  private selectGithub(bot: BotId, login: string) {
    const store = this.github();
    if (store.login(bot)?.toLowerCase() !== login.toLowerCase()) {
      this.pulls.forget(bot);
      this.ctx.storage.sql.exec("DELETE FROM coding_setup WHERE bot = ?", bot);
      store.detach(bot);
    }
    store.select(bot, login);
    return { login, count: store.connection(bot)?.repos.length ?? 0 };
  }

  async ownerGithubSet(account: AccountId, token: OwnerToken, bot?: BotId, installations: { id: number; label: string }[] = []): Promise<{ login: string; count: number }> {
    const key = await kek(this.env);
    const login = token.login;
    const primary = this.githubSignIn();
    const provider = !bot || !primary || primary.login.toLowerCase() === login.toLowerCase() ? "github" : "github:" + login.toLowerCase();
    const sealed = await seal(key, `${account}:owner_signins:${provider}`, JSON.stringify(token));
    if (bot && provider === "github" && this.githubSignIn()?.login !== primary?.login) return this.ownerGithubSet(account, token, bot, installations);
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO owner_signins (provider, login, sealed, at) VALUES (?, ?, ?, ?)", provider, login, sealed, Date.now());
    if (installations.length) {
      const store = this.github();
      for (const { id, label } of installations) store.link(id, label, login, Date.now());
    }
    return bot ? this.selectGithub(bot, login) : { login, count: 0 };
  }

  async ownerGithub(): Promise<{ login: string } | null> {
    const row = this.githubSignIn();
    return row ? { login: row.login } : null;
  }

  async ownerGithubForget(): Promise<void> {
    this.pulls.forget();
    this.ctx.storage.sql.exec("DELETE FROM coding_setup");
    this.ctx.storage.sql.exec("DELETE FROM owner_signins WHERE provider = 'github' OR provider LIKE 'github:%'");
  }

  readonly #refreshingGithub = new Map<string, Promise<OwnerToken | { error: string }>>();

  async #githubToken(account: AccountId, login?: string | null): Promise<OwnerToken | { error: string }> {
    const row = this.githubSignIn(login);
    if (!row) return { error: "Sign in to GitHub to verify repository access." };
    const { provider, sealed } = row;
    const key = `${account}:owner_signins:${provider}`;
    const token = JSON.parse(await unseal(await kek(this.env), key, sealed)) as OwnerToken;
    if (this.githubSignIn(login)?.sealed !== sealed) return { error: "Your GitHub sign-in changed. Try again." };
    const now = Date.now();
    if (token.expiresAt === null || token.expiresAt - OWNER_REFRESH_AHEAD_MS >= now) return token;
    const pending = this.#refreshingGithub.get(sealed);
    if (pending) return pending;
    const refresh = (async () => {
      const next = await refreshedOwner(this.env, token, now);
      if ("error" in next) return next;
      const updated = await seal(await kek(this.env), key, JSON.stringify(next));
      const saved = this.ctx.storage.sql.exec("UPDATE owner_signins SET sealed = ?, at = ? WHERE provider = ? AND sealed = ?", updated, Date.now(), provider, sealed);
      return saved.rowsWritten ? next : { error: "Your GitHub sign-in changed. Try again." };
    })().finally(() => { this.#refreshingGithub.delete(sealed); });
    this.#refreshingGithub.set(sealed, refresh);
    return refresh;
  }

  async epochs(): Promise<Record<string, number>> {
    const rows = this.ctx.storage.sql.exec<{ bot: string; epoch: number }>("SELECT bot, epoch FROM bots WHERE ended_at IS NULL");
    return Object.fromEntries(rows.toArray().map(({ bot, epoch }) => [bot, epoch]));
  }

  async raiseEpoch(bot: BotId): Promise<number> {
    if (!BOT_ID.test(bot)) throw new Error("Invalid bot");
    return this.ctx.storage.sql.exec<{ epoch: number }>(
      "INSERT INTO bots (bot, epoch) VALUES (?, 1) ON CONFLICT(bot) DO UPDATE SET epoch = epoch + 1, ended_at = NULL RETURNING epoch", bot,
    ).one().epoch;
  }

  async editConnector(account: AccountId, bot: BotId, id: string, edit: ConnectorEdit) {
    return this.connectors.edit(account, bot, id, edit);
  }

  async readConnector(account: AccountId, bot: BotId, id: string, operation: string, input: Record<string, unknown>, recipe: Recipe) {
    if (!recipe) return { error: "Missing connector scope." };
    return this.connectors.call(account, bot, id, operation, input, recipe);
  }

  async callConnector(account: AccountId, bot: BotId, id: string, operation: string, input: Record<string, unknown>) {
    return this.connectors.call(account, bot, id, operation, input);
  }

  async lendConnector(account: AccountId, bot: BotId, id: string) {
    return this.connectors.lend(account, bot, id);
  }

  async endBot(bot: BotId, account?: AccountId): Promise<void> {
    this.pulls.forget(bot);
    this.ctx.storage.sql.exec("DELETE FROM coding_setup WHERE bot = ?", bot);
    this.connectors.clear(bot);
    this.ctx.storage.sql.exec("UPDATE bots SET ended_at = ? WHERE bot = ? AND ended_at IS NULL", Date.now(), bot);
    if (account) await this.slack(account).detach(bot, Date.now());
    this.github().detach(bot);
    if (account) await this.googleLeft(account, bot);
  }

  async slackLinks(account: AccountId): Promise<SlackLinkView[]> {
    return this.slack(account).links();
  }

  async slackLink(account: AccountId, refresh: string, replaceForBot?: BotId): Promise<SlackLinkView | { error: string }> {
    return this.slack(account).link(refresh, Date.now(), replaceForBot);
  }

  async slackAttach(account: AccountId, bot: BotId, name: string, team: string, origin: string, app: boolean): Promise<{ url: string } | { error: string }> {
    return this.slack(account).attach(bot, name, team, origin, Date.now(), app);
  }

  async slackInstalled(account: AccountId, nonce: string, code: string, origin: string): Promise<{ bot: BotId; label: string } | { error: string }> {
    return this.slack(account).installed(nonce, code, origin);
  }

  async slackHook(account: AccountId, hook: string): Promise<SlackHook | null> {
    const found = await this.slack(account).hook(hook);
    return found && this.connectors.enabled(found.bot, "slack") ? found : null;
  }

  async slackNames(account: AccountId, bot: BotId, user: string, channel: string): Promise<{ user: string; channel: string }> {
    if (!this.connectors.enabled(bot, "slack")) return { user, channel };
    return this.slack(account).names(bot, user, channel);
  }

  async slackNote(account: AccountId, bot: BotId, channel: string, user: string, thread: string | null, text: string): Promise<boolean> {
    if (!this.connectors.enabled(bot, "slack")) return false;
    return this.slack(account).note(bot, channel, user, thread, text);
  }

  async slackReply(account: AccountId, bot: BotId, ref: string, text: string, handle: string | null): Promise<{ handle: string } | { error: string }> {
    if (!this.connectors.enabled(bot, "slack")) return { error: "Slack is paused." };
    return this.slack(account).reply(bot, ref, text, handle);
  }

  async slackDetach(account: AccountId, bot: BotId): Promise<{ ok: true } | { error: string }> {
    this.connectors.clear(bot, "slack");
    return this.slack(account).detach(bot, Date.now());
  }

  async githubSettings(bot: BotId) {
    const store = this.github();
    const selected = store.login(bot);
    const login = this.githubSignIn(selected)?.login ?? null;
    const links = store.links(login);
    return { login, selected: !!selected && !!login, links: links.map(({ installation, label }) => ({ installation, label })) };
  }

  async githubSelect(bot: BotId, login: string) {
    const row = this.githubSignIn(login);
    if (!row || !login || this.github().login(bot)) return { error: "The GitHub account changed. Reopen the connection to continue." };
    return this.selectGithub(bot, row.login);
  }

  /** Called only after the person installing proved they can see `installation`. */
  async githubLinked(installation: number, label: string, installer: string): Promise<void> {
    this.github().link(installation, label, installer, Date.now());
  }

  async #userRepos(installation: number, token: OwnerToken): Promise<InstalledRepo[] | { error: string }> {
    const store = this.github();
    if (!store.verified(installation, token.login)) return { error: "Reconnect this installation with your GitHub account." };
    const sealed = this.githubSignIn(token.login)?.sealed;
    const repos = await installationRepos(this.env, installation, token.access);
    if (!sealed || sealed !== this.githubSignIn(token.login)?.sealed || !store.verified(installation, token.login)) return { error: "Your GitHub sign-in changed. Try again." };
    return repos;
  }

  async githubAudience(account: AccountId, installation: number, repoId: number) {
    const store = this.github();
    const audience = store.audience(installation, repoId);
    const verified = new Map<string, boolean>();
    const owners: Record<string, string> = {};
    for (const bot of audience.bots) {
      const login = store.login(bot);
      if (!login || !this.connectors.enabled(bot, "github")) continue;
      if (!verified.has(login)) {
        const repos = await this.githubRepos(account, installation, bot);
        verified.set(login, !("error" in repos) && repos.some(r => r.id === repoId));
      }
      if (verified.get(login)) owners[bot] = login;
    }
    const bots = store.audience(installation, repoId).bots.filter(bot => owners[bot] && store.login(bot) === owners[bot] && this.connectors.enabled(bot, "github"));
    return { installer: audience.installer, bots, ...(bots.length && { owners }) };
  }

  async githubRepos(account: AccountId, installation: number, bot?: BotId): Promise<InstalledRepo[] | { error: string }> {
    const store = this.github();
    if (!store.linked(installation)) return { error: "Connect that GitHub account first." };
    const login = bot ? store.login(bot) : null;
    const token = await this.#githubToken(account, login);
    if ("error" in token) return token;
    const result = await this.#userRepos(installation, token);
    if (bot && store.login(bot) !== login) return { error: "Your GitHub sign-in changed. Try again." };
    return result;
  }

  async githubAttach(account: AccountId, bot: BotId, installation: number, picks: RepoPick[], expectedLogin?: string): Promise<GithubConnectionView | { error: string }> {
    const store = this.github();
    const login = this.githubSignIn(store.login(bot))?.login;
    if (!login || (expectedLogin && expectedLogin !== login)) return { error: "Your GitHub sign-in changed. Try again." };
    const installed = await this.githubRepos(account, installation, bot);
    if ("error" in installed) return installed;
    const result = store.attach(bot, installation, picks, installed, Date.now());
    if (!("error" in result)) store.select(bot, login);
    return result;
  }

  async #effectiveConnection(bot: BotId, token: OwnerToken): Promise<GithubConnectionView | null> {
    const store = this.github();
    const saved = store.connection(bot);
    const login = store.login(bot);
    if (!saved || login?.toLowerCase() !== token.login.toLowerCase()) return null;
    const available = await this.#userRepos(saved.installation, token);
    const current = store.connection(bot);
    if ("error" in available || current?.installation !== saved.installation || store.login(bot) !== login) return null;
    const repos = current.repos.flatMap((grant) => {
      const repo = available.find((r) => r.id === grant.id && r.slug.toLowerCase() === grant.slug.toLowerCase());
      return repo ? [{ ...grant, access: repo.access === "write" ? grant.access : repo.access }] : [];
    });
    return { ...current, repos };
  }

  async githubConnection(account: AccountId, bot: BotId): Promise<GithubConnectionView | null> {
    if (!this.github().connection(bot)) return null;
    const token = await this.#githubToken(account, this.github().login(bot));
    return "error" in token ? null : this.#effectiveConnection(bot, token);
  }

  private currentEpoch(bot: BotId, epoch: number | null): boolean {
    return epoch === null || this.ctx.storage.sql.exec<{ epoch: number }>("SELECT epoch FROM bots WHERE bot = ? AND ended_at IS NULL", bot).toArray()[0]?.epoch === epoch;
  }

  async githubScope(account: AccountId, bot: BotId, epoch: number | null): Promise<GithubScope | null> {
    const enabled = () => this.currentEpoch(bot, epoch) && this.connectors.enabled(bot, "github");
    if (!enabled()) return null;
    const found = await this.githubConnection(account, bot);
    return found && enabled() ? { installation: found.installation, repos: found.repos } : null;
  }

  automaticPull(bot: BotId, slug: string, number: number, head: string) {
    return this.pulls.automatic(bot, slug, number, head);
  }

  unattendedPull(bot: BotId, slug: string, number: number) {
    return this.pulls.unattended(bot, slug, number);
  }

  async trackPull(publication: Publication, revise: boolean, pending: boolean) {
    const login = this.github().login(publication.bot);
    if (!login) return "Reconnect this GitHub installation.";
    const error = this.pulls.register(publication, login, revise, pending);
    if (!error) await this.schedule();
    return error;
  }

  async codingSignal(signal: CodingSignal) {
    if (this.pulls.signal(signal)) await this.schedule();
  }

  private async codingToken(p: Publication, login: string) {
    const repo = repoName(p.slug);
    if (!repo || this.github().login(p.bot) !== login) return null;
    const access = gitAccess(await this.githubScope(p.account, p.bot, null), repo, "write");
    if ("status" in access || access.id !== p.repo || access.installation !== p.installation) return null;
    const token = await connectionToken(this.env, p.installation, repo, p.repo, "write", Date.now());
    return "error" in token ? null : token;
  }

  readonly #enablingCoding = new Set<number>();

  async githubCoding(account: AccountId, bot: BotId, slug: string, id: number, plan: Extract<CodingRepository, { state: "enable" }> | null,
    pending?: { installation: number; login: string }): Promise<CodingRepository | { error: string }> {
    const repo = repoName(slug);
    if (!repo) return { error: "Select a repository." };
    const token = await this.#githubToken(account, this.github().login(bot));
    if ("error" in token) return token;
    const scope = await this.#effectiveConnection(bot, token);
    const access = gitAccess(scope, repo, "write");
    if ("status" in access) return { error: access.message };
    if (id !== access.id || !this.connectors.enabled(bot, "github") ||
        (pending && (pending.installation !== access.installation || pending.login !== token.login))) return { error: "GitHub access changed. Check the connection." };
    const sql = this.ctx.storage.sql;
    if (plan && this.#enablingCoding.has(id)) return { error: "Already enabling pull requests. Check again shortly." };
    if (plan) this.#enablingCoding.add(id);
    try {
      const auth = await connectionToken(this.env, access.installation, repo, id, "read", Date.now());
      if ("error" in auth) return { error: auth.message };
      const read = auth.token;
      if (!pending) {
        const [held] = sql.exec<{ pr: number }>("SELECT pr FROM coding_setup WHERE repo = ? AND installation = ? AND login = ? AND expires > ?", id, access.installation, token.login, Date.now()).toArray();
        if (held) {
          const response = await github(`/repos/${slug}/pulls/${held.pr}`, read);
          const pull = await expect<{ state: string }>(response, "Setup pull request");
          if (pull.state === "open") return { state: "review", number: held.pr };
        }
      }
      const result = await codingRepository({ repo, id, owner: token.access, login: token.login, read, appId: this.env.GITHUB_APP_ID! }, plan, !!pending);
      if (result.state === "review") {
        sql.exec("INSERT OR REPLACE INTO coding_setup VALUES (?, ?, ?, ?, ?, ?, ?, ?)", id, access.installation, bot, slug, token.login, result.number, JSON.stringify(plan), Date.now() + 7 * 86400_000);
      } else if (result.state === "ready") sql.exec("DELETE FROM coding_setup WHERE repo = ?", id);
      return result;
    } catch (error) {
      if (!(error instanceof GitHubFailure)) throw error;
      if (error.status === 403 && /resource not accessible|permission/i.test(error.message)) {
        return { error: "Check the GitHub App’s Administration and Workflows permissions for this repository." };
      }
      return { error: error.message };
    } finally {
      if (plan) this.#enablingCoding.delete(id);
    }
  }

  async finishCodingSetup(account: AccountId, installation: number, id: number, number: number, merged: boolean) {
    const [held] = this.ctx.storage.sql.exec<{ bot: BotId; slug: string; login: string; plan: string; expires: number }>(
      "DELETE FROM coding_setup WHERE repo = ? AND installation = ? AND pr = ? RETURNING bot, slug, login, plan, expires", id, installation, number,
    ).toArray();
    if (!held || !merged || held.expires < Date.now()) return;
    return this.githubCoding(account, held.bot, held.slug, id, JSON.parse(held.plan), { installation, login: held.login });
  }

  async githubDetach(bot: BotId): Promise<{ ok: true }> {
    this.pulls.forget(bot);
    this.ctx.storage.sql.exec("DELETE FROM coding_setup WHERE bot = ?", bot);
    this.connectors.clear(bot, "github");
    this.github().detach(bot);
    return { ok: true };
  }

  async googleLinks(account: AccountId): Promise<GoogleLinkView[]> {
    return this.google(account).links();
  }

  async googleLinked(account: AccountId, grant: GoogleGrant): Promise<void> {
    await this.google(account).link(grant, Date.now());
    this.googleAccessCache.delete(grant.subject);
    await this.googleSoon();
  }

  async googleAttach(account: AccountId, bot: BotId, subject: string, products: GoogleProduct[]): Promise<GoogleConnectionView | { error: string }> {
    const store = this.google(account);
    const before = store.connection(bot)?.subject;
    const done = store.attach(bot, subject, products, Date.now());
    if ("error" in done) return done;
    if (before && before !== subject) await this.googleUnused(account, before);
    await this.googleSoon();
    return done;
  }

  async googleConnection(account: AccountId, bot: BotId): Promise<GoogleConnectionView | null> {
    return this.google(account).connection(bot);
  }

  async googleDetach(account: AccountId, bot: BotId): Promise<{ ok: true }> {
    this.connectors.clear(bot, "google");
    await this.googleLeft(account, bot);
    return { ok: true };
  }

  private async googleLeft(account: AccountId, bot: BotId): Promise<void> {
    const store = this.google(account);
    const before = store.connection(bot)?.subject;
    store.detach(bot);
    if (before) await this.googleUnused(account, before);
    await this.googleSoon();
  }

  /** Bucky keeps no access to a Google account that none of the bots uses. */
  private async googleUnused(account: AccountId, subject: string): Promise<void> {
    const left = await this.google(account).drop(subject);
    if (!left) return;
    this.googleAccessCache.delete(subject);
    const revoked = left.refreshToken !== null && (await giveBack(this.env, left.refreshToken, left.watching));
    console.log(JSON.stringify({ "event.name": "gateway.google_unlinked", "gateway.revoked": revoked }));
    await this.env.DIRECTORY.prepare("DELETE FROM routes WHERE provider = 'google' AND account = ? AND grant_id = ?").bind(account, subject).run();
  }

  /** An access token for `bot`'s use of `product`, minted from its link's sealed refresh token and kept here until a
   * minute before it expires; or why the bot may not use it. */
  async googleAccess(account: AccountId, bot: BotId, product: GoogleProduct): Promise<{ token: string } | { error: string }> {
    if (!this.connectors.enabled(bot, "google")) return { error: "Google is paused." };
    const store = this.google(account);
    const connection = store.connection(bot);
    if (!connection) return { error: `This bot has no Google connector. The owner adds one in its settings to give it ${PRODUCT_NAMES[product]}.` };
    if (!connection.products.includes(product)) return { error: `This bot's Google connector does not include ${PRODUCT_NAMES[product]}. The owner adds it in its settings.` };
    const lent = await this.googleToken(account, store, connection.subject);
    if (store.untold(hearsMail(this.env)).length) await this.googleSoon();
    return lent;
  }

  /** New inbox mail in `mailbox` since the last push, handed over as one `google.mail` per message for each bot given
   * Gmail. The history id moves on only once all of it is, so the next push or watch catches up on what failed. */
  async googleMailArrived(account: AccountId, mailbox: string, pushed: string, began: number): Promise<number> {
    const store = this.google(account);
    const link = store.watches().find((w) => w.mailbox === mailbox);
    if (!link || link.gmail.length === 0) return 0;
    if (link.historyId === null) {
      store.advance(link.subject, pushed);
      return 0;
    }
    const { count, whole, latest } = await this.googleCaughtUp(account, store, link, link.historyId, began);
    if (whole) store.advance(link.subject, latest !== null && BigInt(latest) > BigInt(pushed) ? latest : pushed);
    return count;
  }

  private async googleCaughtUp(account: AccountId, store: GoogleStore, link: GoogleWatch, since: string, began: number): Promise<{ count: number; whole: boolean; latest: string | null }> {
    const nothing = { count: 0, whole: false, latest: null };
    const token = await this.googleToken(account, store, link.subject);
    if ("error" in token) return nothing;
    const gmail = googleEndpoints(this.env).gmail;
    const get = (path: string) => fetch(`${gmail}${path}`, { headers: { authorization: `Bearer ${token.token}` } }).catch(() => null);
    const added = new Set<string>();
    let latest: string | null = null;
    let page: string | undefined;
    for (let pages = 0; pages < 5; pages++) {
      const query = new URLSearchParams({ startHistoryId: since, historyTypes: "messageAdded", labelId: "INBOX", maxResults: "100", ...(page ? { pageToken: page } : {}) });
      const response = await get(`/users/me/history?${query}`);
      if (response?.status === 404) return { ...nothing, whole: true };
      if (!response?.ok) return nothing;
      const body = (await response.json()) as { history?: { messagesAdded?: { message: MailMessage }[] }[]; historyId?: string; nextPageToken?: string };
      for (const h of body.history ?? []) for (const a of h.messagesAdded ?? []) if (inboxMail(a.message.labelIds)) added.add(a.message.id);
      if (body.historyId) latest = body.historyId;
      page = body.nextPageToken;
      if (!page) break;
    }
    const ids = [...added].slice(-MOST_MAIL);
    const read: MailMessage[] = [];
    let whole = true;
    for (let i = 0; i < ids.length; i += MAIL_AT_ONCE) {
      for (const response of await Promise.all(ids.slice(i, i + MAIL_AT_ONCE).map((id) => get(`/users/me/messages/${id}?format=full`)))) {
        if (response?.ok) read.push(await response.json());
        else if (response?.status !== 404 && response?.status !== 400) whole = false;
      }
    }
    const bots = link.gmail.filter((bot) => this.connectors.enabled(bot, "google"));
    const events = read.filter((m) => inboxMail(m.labelIds)).flatMap((m) => {
      const h = mailHappening(m, link.mailbox);
      return bots.map((bot): ConnectorEvent => ({ id: `gmail:${link.subject}:${m.id}`, kind: "google.mail", bot, connection: "google", ...h, reply: null, at: began }));
    });
    if (events.length && !(await happened(this.env, account, events, began))) whole = false;
    return { count: events.length, whole, latest };
  }

  private async schedule() {
    const google = await this.ctx.storage.get<number>("google_due") ??
      (GoogleStore.account(this.ctx.storage.sql) ? await this.ctx.storage.getAlarm() : null);
    const next = Math.min(google || Infinity, this.pulls.next() ?? Infinity);
    if (Number.isFinite(next)) await this.ctx.storage.setAlarm(Math.max(Date.now() + 1, next));
    else await this.ctx.storage.deleteAlarm();
  }

  async alarm(): Promise<void> {
    const google = await this.ctx.storage.get<number>("google_due");
    if (google === undefined || this.pulls.next() === null || (google > 0 && google <= Date.now())) await this.refreshGoogle();
    await this.pulls.run((p, login) => this.codingToken(p, login));
    await this.schedule();
  }

  private async refreshGoogle(): Promise<void> {
    const account = GoogleStore.account(this.ctx.storage.sql) as AccountId | null;
    if (!account) {
      await this.ctx.storage.put("google_due", 0);
      return;
    }
    const store = this.google(account);
    const now = Date.now();
    for (const { subject, since } of store.unused()) if (since + UNUSED_GRANT_MS <= now) await this.googleUnused(account, subject);
    for (const { subject, endsAt, ended } of store.watches()) {
      if (ended || endsAt === null || endsAt > now) continue;
      this.googleAccessCache.delete(subject);
      if ("token" in (await this.googleToken(account, store, subject))) store.lasts(subject);
    }
    for (const link of store.watches()) {
      if (link.ended) continue;
      await this.googleWatch(account, store, link, now).catch((e: unknown) => console.log(JSON.stringify({ "event.name": "gateway.google_watch_failed", "gateway.message": String(e) })));
      if (link.calendar.length) await this.googleCalendar(account, store, link, now).catch((e: unknown) => console.log(JSON.stringify({ "event.name": "gateway.google_calendar_failed", "gateway.message": String(e) })));
    }
    await this.googleTell(account, store);
    await this.googleSoon(false);
  }

  /** The Desk hears how each bot's Google stands, once for every change. */
  private async googleTell(account: AccountId, store: GoogleStore): Promise<void> {
    for (const { bot, health } of store.untold(hearsMail(this.env))) {
      const known = await this.env.NOTICES?.connectionStands?.(account, bot, "google", health).catch(() => false);
      if (known !== false) store.told(bot, health);
    }
  }

  private async googleWatch(account: AccountId, store: GoogleStore, link: GoogleWatch, now: number): Promise<void> {
    const gmail = googleEndpoints(this.env).gmail;
    const watching = link.watchExpires !== null;
    if (link.gmail.length === 0) {
      if (!watching) return;
      const token = await this.googleToken(account, store, link.subject);
      if (!("error" in token)) await fetch(`${gmail}/users/me/stop`, { method: "POST", headers: { authorization: `Bearer ${token.token}` } });
      store.watched(link.subject, null, null);
      return;
    }
    if (!hearsMail(this.env) || (watching && link.watchExpires! - now > WATCH_RENEW_LEFT_MS)) return;
    const token = await this.googleToken(account, store, link.subject);
    if ("error" in token) return;
    const response = await fetch(`${gmail}/users/me/watch`, {
      method: "POST",
      headers: { authorization: `Bearer ${token.token}`, "content-type": "application/json" },
      body: JSON.stringify({ topicName: this.env.GOOGLE_PUSH_TOPIC, labelIds: ["INBOX"], labelFilterBehavior: "INCLUDE" }),
    });
    const body = (await response.json().catch(() => ({}))) as { historyId?: string; expiration?: string };
    if (!response.ok || !body.expiration) {
      const passing = response.status === 401 || response.status === 429 || response.status >= 500;
      if (!passing && !(watching && link.watchExpires! > now)) store.watchRefused(link.subject);
      throw new Error(`Gmail refused the watch (${response.status})`);
    }
    // A push can get lost, so each new watch looks at what came since the last one.
    const missed = link.historyId === null ? null : await this.googleCaughtUp(account, store, link, link.historyId, now);
    store.watched(link.subject, missed?.whole === false ? link.historyId : missed?.latest ?? body.historyId ?? null, Number(body.expiration));
    console.log(JSON.stringify({ "event.name": "gateway.google_watched", "gateway.renewed": watching, "gateway.missed": missed?.count ?? 0 }));
  }

  private async googleCalendar(account: AccountId, store: GoogleStore, link: GoogleWatch, now: number): Promise<void> {
    const token = await this.googleToken(account, store, link.subject);
    if ("error" in token) return;
    const query = new URLSearchParams({ timeMin: new Date(now).toISOString(), timeMax: new Date(now + SOON_MS).toISOString(), singleEvents: "true", orderBy: "startTime", maxResults: "20" });
    const response = await fetch(`${googleEndpoints(this.env).calendar}/calendars/primary/events?${query}`, { headers: { authorization: `Bearer ${token.token}` } });
    if (!response.ok) return;
    const items = ((await response.json()) as { items?: CalendarEvent[] }).items ?? [];
    const events: ConnectorEvent[] = [];
    const keys: string[] = [];
    for (const item of items) {
      const soon = soonHappening(item, link.mailbox, now);
      if (!soon || store.wasAnnounced(link.subject, soon.key)) continue;
      const { key, ...h } = soon;
      keys.push(key);
      for (const bot of link.calendar) if (this.connectors.enabled(bot, "google")) events.push({ id: `calendar:${link.subject}:${key}`, kind: "google.event_soon", bot, connection: "google", ...h, reply: null, at: now });
    }
    if (events.length === 0) return;
    if (await happened(this.env, account, events, now)) for (const key of keys) store.announced(link.subject, key, now);
  }

  /** Sets the next alarm: at once after a change (`now`), then every SOON_EVERY_MS while a bot is given Calendar, else
   * when the first Gmail watch is due for renewal, else none. */
  private async googleSoon(now = true): Promise<void> {
    const account = GoogleStore.account(this.ctx.storage.sql) as AccountId | null;
    if (!account) return;
    const at = Date.now();
    if (now) {
      await this.ctx.storage.put("google_due", at + 1000);
      return this.schedule();
    }
    const store = this.google(account);
    const links = store.watches().filter((l) => !l.ended);
    const due = [
      ...(links.some((l) => l.calendar.length) ? [at + SOON_EVERY_MS] : []),
      ...links.filter((l) => l.gmail.length && l.watchExpires !== null).map((l) => Math.max(at + 60_000, l.watchExpires! - WATCH_RENEW_LEFT_MS)),
      ...links.flatMap((l) => (l.endsAt === null ? [] : [Math.max(at + 60_000, l.endsAt)])),
      ...store.unused().map(({ since }) => Math.max(at + 60_000, since + UNUSED_GRANT_MS)),
      ...(links.some((l) => l.gmail.length && l.watchExpires === null && hearsMail(this.env)) || store.untold(hearsMail(this.env)).length ? [at + 3_600_000] : []),
    ];
    if (due.length) await this.ctx.storage.put("google_due", Math.min(...due));
    else await this.ctx.storage.put("google_due", 0);
  }

  private async googleToken(account: AccountId, store: GoogleStore, subject: string): Promise<{ token: string } | { error: string }> {
    const now = Date.now();
    const cached = this.googleAccessCache.get(subject);
    if (cached && cached.expiresAt - 60_000 > now) return { token: cached.token };
    const refresh = await store.refreshToken(subject);
    if (!refresh) return { error: "This bot's Google account is no longer connected." };
    const minted = await mintAccess(this.env, refresh, now);
    const ended = "error" in minted && minted.revoked;
    if ((ended || "token" in minted) && store.stands(subject, ended)) await this.googleTell(account, store);
    if ("error" in minted) return { error: minted.error };
    this.googleAccessCache.set(subject, minted);
    return { token: minted.token };
  }

  /** Google refused a cached access token: a new one shows whether it still accepts the grant. */
  async googleRefused(account: AccountId, bot: BotId): Promise<void> {
    const store = this.google(account);
    const connection = store.connection(bot);
    if (!connection) return;
    this.googleAccessCache.delete(connection.subject);
    await this.googleToken(account, store, connection.subject);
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
    sql.exec("DELETE FROM model_recovery WHERE login = ?", id);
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

  /** Only the metadata needed for the machine's placeholders, from one selection of each login. */
  async machineLogins(account: AccountId, bot: BotId): Promise<MachineLogins> {
    const logins: MachineLogins = {};
    const claude = this.loginFor(bot, "anthropic");
    if (claude) logins.anthropic = claude.kind;
    const row = this.loginFor(bot, "openai");
    if (!row) return logins;
    if (row.kind === "api-key") return { ...logins, openai: { kind: "api-key" } };
    try {
      const secret = JSON.parse(await unseal(await kek(this.env), where(account, row.id), row.sealed)) as ModelSecret;
      if (!("accountId" in secret)) return logins;
      const plan = (jwtClaims(secret.accessToken)["https://api.openai.com/auth"] as { chatgpt_plan_type?: unknown } | undefined)?.chatgpt_plan_type;
      return { ...logins, openai: { kind: "subscription", accountId: secret.accountId, planType: typeof plan === "string" ? plan : null } };
    } catch {
      return logins;
    }
  }

  /** The credential a live bot runs `provider` on. `epoch` is the token's, checked here at the source, so a revoked
   * token gets nothing however warm the caller's caches are; null only for the founder's legacy tokens, which the
   * founder Ledger already checked. A ChatGPT token near expiry or refused before expiry is refreshed once, and its replacement
   * stored before the answer, so one refresh token is never spent twice. */
  async lendModel(account: AccountId, bot: BotId, epoch: number | null, provider: ModelProvider, rejected?: { login: string; accessToken: string }): Promise<Lent | NotLent> {
    const sql = this.ctx.storage.sql;
    const live = () => this.currentEpoch(bot, epoch);
    const stale: NotLent = { refused: "stale", message: "This bot token was replaced or revoked." };
    if (!live()) return stale;
    const row = this.loginFor(bot, provider);
    if (!row) return { refused: "none", message: `No ${provider === "anthropic" ? "Claude" : "OpenAI"} sign-in for this bot. Sign in from the app's account settings.` };
    if (rejected && rejected.login !== row.id) return { refused: "none", message: "The selected model sign-in changed. Try again." };
    let secret: ModelSecret;
    try {
      secret = JSON.parse(await unseal(await kek(this.env), where(account, row.id), row.sealed)) as ModelSecret;
    } catch {
      return { refused: "broken", message: "This sign-in can no longer be read. Sign in again from the app." };
    }
    if (secret.provider === "openai" && secret.kind === "subscription") {
      if (this.loginFor(bot, provider)?.sealed !== row.sealed) return this.lendModel(account, bot, epoch, provider, rejected);
      let pending = this.refreshing.get(row.id);
      if (!pending) {
        const recovery = sql.exec<{ retry_at: number | null; transient: number }>(
          "SELECT retry_at, transient FROM model_recovery WHERE login = ?", row.id,
        ).toArray()[0];
        if (recovery?.retry_at === null) return RECONNECT_CHATGPT;
        const now = Date.now();
        const cooling = recovery && recovery.retry_at > now;
        if (cooling && recovery.transient) return REFRESH_UNAVAILABLE;
        if (rejected?.accessToken === secret.accessToken || secret.expiresAt - REFRESH_AHEAD_MS <= now || row.state === "expired") {
          if (cooling) {
            sql.exec("UPDATE model_logins SET state = 'expired' WHERE id = ?", row.id);
            return RECONNECT_CHATGPT;
          }
          pending = this.refreshChatgpt(account, row, secret).finally(() => this.refreshing.delete(row.id));
          this.refreshing.set(row.id, pending);
        }
      }
      if (pending) {
        const answer = await pending;
        if (!live()) return stale;
        if (this.loginFor(bot, provider)?.id !== row.id) return { refused: "none", message: "The selected model sign-in changed. Try again." };
        return answer;
      }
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
    const sql = this.ctx.storage.sql;
    const tokens = answer.ok ? chatgptTokens(answer.body, secret) : null;
    if (!tokens || tokens.accountId !== secret.accountId || tokens.expiresAt <= Date.now()) {
      const terminal = answer.status === 400 || answer.status === 401 || !!(tokens && tokens.accountId !== secret.accountId);
      if (sql.exec("SELECT 1 FROM model_logins WHERE id = ? AND sealed = ?", row.id, row.sealed).toArray().length) {
        if (terminal) sql.exec("UPDATE model_logins SET state = 'expired' WHERE id = ?", row.id);
        sql.exec("INSERT OR REPLACE INTO model_recovery (login, retry_at, transient) VALUES (?, ?, ?)", row.id, terminal ? null : Date.now() + LEND_MS, terminal ? 0 : 1);
      }
      console.log(JSON.stringify({ event: "model.refresh_failed", status: answer.status, reconnect: terminal }));
      return terminal ? RECONNECT_CHATGPT : REFRESH_UNAVAILABLE;
    }
    const next: ModelSecret = { ...secret, accessToken: tokens.accessToken, refreshToken: tokens.refreshToken, expiresAt: tokens.expiresAt };
    const sealed = await seal(await kek(this.env), where(account, row.id), JSON.stringify(next));
    const changed = sql.exec("UPDATE model_logins SET sealed = ?, expires_at = ?, state = 'ok' WHERE id = ? AND sealed = ?", sealed, next.expiresAt, row.id, row.sealed);
    if (!changed.rowsWritten) return RECONNECT_CHATGPT;
    sql.exec("INSERT OR REPLACE INTO model_recovery (login, retry_at) VALUES (?, ?)", row.id, Date.now() + LEND_MS);
    return { value: { ...next, login: row.id }, until: lendUntil(next), state: "ok" };
  }
}

/** A GitHub token this close to expiring is refreshed before it is used. */
const OWNER_REFRESH_AHEAD_MS = 5 * 60_000;

function where(account: AccountId, id: string): string {
  return `${account}:model_logins:${id}`;
}

function lendUntil(secret: ModelSecret): number {
  const now = Date.now();
  return secret.provider === "openai" && secret.kind === "subscription" ? Math.min(now + LEND_MS, secret.expiresAt - REFRESH_AHEAD_MS) : now + LEND_MS;
}

async function openaiJson(url: string, body: Record<string, string>): Promise<{ ok: boolean; status: number; body: Record<string, unknown> }> {
  return openai(url, { "content-type": "application/json" }, JSON.stringify(body));
}

async function openaiForm(url: string, body: Record<string, string>): Promise<{ ok: boolean; status: number; body: Record<string, unknown> }> {
  return openai(url, { "content-type": "application/x-www-form-urlencoded" }, new URLSearchParams(body).toString());
}

async function openai(url: string, headers: Record<string, string>, body: string): Promise<{ ok: boolean; status: number; body: Record<string, unknown> }> {
  try {
    const response = await fetch(url, { method: "POST", headers, body, signal: AbortSignal.timeout(15_000) });
    return { ok: response.ok, status: response.status, body: ((await response.json().catch(() => ({}))) ?? {}) as Record<string, unknown> };
  } catch {
    return { ok: false, status: 0, body: {} };
  }
}

export function vault(env: Env, account: AccountId) {
  return env.VAULT.getByName(accountId(account));
}
