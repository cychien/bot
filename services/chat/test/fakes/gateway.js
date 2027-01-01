// The gateway's GatewayRpc as chat sees it: bot tokens named after Sprites (which a spec may revoke), and a fixed
// day of spending.
import { WorkerEntrypoint } from "cloudflare:workers";

const TOKENS = { "bot-brew": "brew-site", "bot-seo": "seo", "bot-laptop": "laptop", "bot-garden-token": "bot-garden" };
// Bot ids whose make or delete the fake refuses, and every call it took.
const refuse = new Set();
const botCalls = [];
const revoked = new Set();
let LIBRARY_HEAD = "b".repeat(40);
const sessions = new Map([["cs_phone", "iPhone Safari"]]);
let announced = [];
const awayFrom = new Set();
const accountOf = (token) => (token.startsWith("cs2.") ? token.split(".")[1] : "owner");

const setupPermits = [];
// The keys that bots made themselves, as the Desk had them kept.
const keptKeys = [];

let pool = null;
let ownerLogin = null;
const poolCalls = [];

async function wakeMachine(account, bot, machine, why, warm) {
  poolCalls.push({ op: "wake", account, bot, machine, why, warm });
  const { unavailable, wake } = pool;
  while (pool.late) await new Promise((later) => setTimeout(later, 5));
  if (unavailable) throw new Error("pool unavailable");
  return wake;
}

async function cancelWake(account, bot, machine) {
  while (pool.lateCancel) await new Promise((later) => setTimeout(later, 5));
  poolCalls.push({ op: "cancel", account, bot, machine });
}

async function placeMachine(account, bot, preferred, provider, session) {
  if ((await this.signedIn(session))?.account !== account) return { error: "Signed out" };
  poolCalls.push({ op: "place", account, bot, preferred, provider });
  return pool.place ?? { machine: { provider: "sprites", cell: "bot-979", name: preferred, origin: `https://http--${preferred}--default--bot-979.sprites.app` } };
}

const FLY = { provider: "sprites", name: "Fly Sprites", perAccount: 10, available: true };

async function machineOptions(account) {
  poolCalls.push({ op: "options", account });
  return pool.options ?? [FLY];
}

async function makeMachine(account, bot, machine, spec, session) {
  if (session !== null && (await this.signedIn(session))?.account !== account) return { error: "provider", message: "Signed out" };
  botCalls.push(["make", bot]);
  if (refuse.has(`make:${bot}`)) return { error: "provider", message: "forking the template: quota_exceeded" };
  poolCalls.push({ op: "make", account, bot, machine, spec });
  if (pool.unavailable) throw new Error("pool unavailable");
  return pool.make ?? { kind: "made", machine, generation: 1 };
}

async function reportMachine(account, bot, machine, report) {
  poolCalls.push({ op: "report", account, bot, report });
  if (pool.failReport) throw new Error("report unavailable");
  return pool.hold ?? { generation: report.generation, held: report.busy.length > 0 || report.interactedAt !== null };
}

async function machineAwake(account, bot, machine) {
  poolCalls.push({ op: "awake", account, bot, machine });
}

// Slack: the replies the Desk posted, how many more to fail, and the workspaces linked.
const replies = [];
let replyFailures = 0;
const slackLinks = [];
const githubConnections = new Map();
const githubIdentities = new Map();
const googleConnections = new Map();

const CLAUDE_LOGIN = { id: "ml_1", provider: "anthropic", kind: "subscription", label: "Claude subscription", state: "ok", createdAt: 1 };
const modelLogins = [CLAUDE_LOGIN];

export class GatewayRpc extends WorkerEntrypoint {
  async operations() {
    return [
      { name: "gmail-search", provider: "gmail", method: "POST", summary: "Find mail in Gmail", pricing: "free", params: [{ name: "q", required: false, description: "Gmail query" }] },
      { name: "search-volume", provider: "dataforseo", method: "POST", summary: "Keyword search volumes", pricing: "0.01 USD per task", params: [{ name: "keywords", required: true, description: "keywords" }] },
    ];
  }

  async editConnector(token, bot, id, edit) {
    if (!(await this.signedIn(token))) return { error: "Signed out" };
    return { ok: true };
  }

  async keepConnector(account, bot, id, recipe, secret) {
    keptKeys.push({ account, bot, id, recipe, secret });
    return { ok: true };
  }

  async kept() {
    return keptKeys;
  }

  async readConnector(account, bot, id, operation, input) {
    const result = await this.callConnector(account, bot, id, operation, input);
    return { ok: true, text: JSON.stringify({ status: 200, data: JSON.parse(result.text) }) };
  }

  async callConnector(account, bot, id, operation, input) {
    return { ok: true, text: JSON.stringify({ account, bot, id, operation, input }) };
  }

  /** `bk1.<kid>.<account>.<bot>.<epoch>.<mac>` names its account and bot, unchecked: chat trusts identify's answer. */
  async identify(token) {
    if (token.startsWith("bk1.") || token.startsWith("bks1.")) {
      const [, , account, bot] = token.split(".");
      return revoked.has(token) ? null : { account, bot };
    }
    const name = await this.machineToken(token);
    return name && { account: "owner", bot: name.replace(/^bot-/, ""), legacyMachine: name };
  }

  async signedIn(token) {
    const found = await this.clientSession(token);
    return found && { account: accountOf(token), session: found.id, device: found.device };
  }

  /** Spec control: the account's model sign-ins. */
  async useModelLogins(logins) {
    modelLogins.splice(0, modelLogins.length, ...logins);
  }


  /** Spec control: a device signed in to `token`'s account. */
  async addSession(token, device) {
    sessions.set(token, device);
  }

  async machineToken(token) {
    return revoked.has(token) ? null : (TOKENS[token] ?? null);
  }

  async announcement(token, on) {
    const [newest] = announced.filter(({ shownOn }) => shownOn === "all" || shownOn === on);
    return { announcement: newest && !awayFrom.has(`${accountOf(token)}:${newest.id}`) ? newest.view : null };
  }

  async announcements(token, on) {
    return { announcements: announced.filter(({ shownOn }) => shownOn === "all" || shownOn === on).map(({ view }) => view) };
  }

  async putAnnouncementAway(token, id) {
    awayFrom.add(`${accountOf(token)}:${id}`);
    return { ok: true };
  }

  /** Spec control: one more thing that everyone is told, or null to take all of them back. */
  async announce(next) {
    if (!next) announced = [];
    else {
      const { shownOn = "all", ...view } = next;
      announced = [{ id: view.id, shownOn, view: { details: null, image: null, ...view } }, ...announced].sort((a, b) => b.view.publishedAt - a.view.publishedAt);
    }
  }

  async signInMethods() {
    return { google: true, beta: true };
  }

  /** Google as a code per person: `g-owner` signs the owner in, `g-stranger` joins the waitlist. */
  async googleStart(site, ask) {
    const state = btoa(JSON.stringify({ nonce: ask.nonce, invite: ask.invite, device: ask.device, next: ask.next }));
    return { url: `https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=${encodeURIComponent(site.origin + "/v1/client/signin/callback")}&state=${state}` };
  }

  async googleFinish(site, back) {
    const state = JSON.parse(atob(back.state));
    if (state.nonce !== back.nonce) return { reason: "signin_expired", error: "That sign-in expired or was started in another browser. Sign in again." };
    if (back.code !== "g-owner") return { reason: "waitlisted", error: "You’re on the waitlist. We’ll email you when a place opens up." };
    const token = "cs2.owner." + "g".repeat(43);
    sessions.set(token, state.device);
    return { session: token, next: state.next };
  }

  async clientEnrollOptions(site, code) {
    return code === "GOODCODE" ? { challengeId: "ch_enroll", options: { rp: { id: site.rpID } } } : { error: "That code is wrong or expired." };
  }

  async clientEnroll(site, challengeId, response, device) {
    if (challengeId !== "ch_enroll" || response?.ok !== true) return { error: "The passkey could not be verified." };
    sessions.set("cs_enrolled", device);
    return { session: "cs_enrolled" };
  }

  async clientSignInOptions(site) {
    return { challengeId: "ch_sign_in", options: { rpId: site.rpID } };
  }

  async clientSignIn(site, challengeId, response, device) {
    if (challengeId !== "ch_sign_in" || response?.ok !== true) return { error: "That passkey is not registered with this gateway." };
    sessions.set("cs_signed_in", device);
    return { session: "cs_signed_in" };
  }

  async clientSession(token) {
    return sessions.has(token) ? { id: "s_" + token, device: sessions.get(token) } : null;
  }

  /** The app's sign-in: the code says whose it is, and only the challenge's own word opens it. */
  async appCode(token, challenge) {
    const signed = await this.signedIn(token);
    return signed ? { code: `${signed.account}.${challenge}` } : { error: "Signed out" };
  }

  async appSession(code, verifier, device) {
    const proof = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
    if (code !== `owner.${Array.from(proof, (byte) => byte.toString(16).padStart(2, "0")).join("")}`) return { error: "That sign-in expired. Start again from the Bucky app." };
    sessions.set("cs2.owner." + "m".repeat(43), device);
    return { session: "cs2.owner." + "m".repeat(43) };
  }

  async clientSignOut(token) {
    sessions.delete(token);
  }

  /** Spec controls, not part of the gateway's contract. */
  async endSession(token) {
    sessions.delete(token);
  }

  async revoke(token) {
    revoked.add(token);
  }

  async decide(token, id, decision) {
    botCalls.push(["decide", id, decision, sessions.get(token) ?? null]);
    if (!sessions.has(token) || revoked.has(token)) return { error: "Sign in again: this device's session ended." };
    if (!/^[tg]_/.test(id)) return { error: `There is no request ${id}.` };
    return { status: decision === "approve" ? "approved" : "denied" };
  }

  async libraryTree(token) {
    if (!sessions.has(token)) return { error: "Sign in again: this device's session ended." };
    return { commit: LIBRARY_HEAD, repo: "cychien/bot", files: [{ path: "global/AGENTS.md", sha: "a".repeat(40), size: 8 }] };
  }

  async libraryFile(token, path, sha) {
    if (!sessions.has(token)) return { error: "Sign in again: this device's session ended." };
    return { path, sha, text: "# rules\n" };
  }

  async librarySaveOptions(site, token, change) {
    if (!sessions.has(token)) return { error: "Sign in again: this device's session ended." };
    return { challengeId: "ch_save", options: { rpId: site.rpID, change } };
  }

  async librarySave(site, token, challengeId, response, change) {
    botCalls.push(["librarySave", challengeId, change?.base ?? null]);
    if (!sessions.has(token)) return { error: "Sign in again: this device's session ended." };
    if (challengeId !== "ch_save" || response?.ok !== true) return { error: "The passkey did not verify you." };
    if (change?.base !== LIBRARY_HEAD) return { error: "global/AGENTS.md changed since you opened it. Reload it, then make your edit again.", conflict: true };
    LIBRARY_HEAD = "c".repeat(40);
    return { commit: LIBRARY_HEAD };
  }

  async modelSettings(token) {
    if (!sessions.has(token)) return { error: "Sign in again: this device's session ended." };
    return { logins: modelLogins, defaults: { anthropic: "ml_1" }, bots: {} };
  }

  async addModelKey(token, provider, value) {
    botCalls.push(["addModelKey", provider, value]);
    if (!value.startsWith("sk-")) return { error: "That is not a key." };
    const login = { id: "ml_2", provider, kind: "api-key", label: "API key …" + value.slice(-4), state: "ok", createdAt: 1 };
    modelLogins.push(login);
    return login;
  }

  async addModelSignIn(token, provider, step) {
    botCalls.push(["addModelSignIn", provider, step]);
    return "start" in step ? { pending: { code: "ABCD-1234", url: "https://auth.openai.com/codex/device", poll: "p1", interval: 5 } } : { waiting: true };
  }

  async useModelLogin(token, bot, provider, login) {
    botCalls.push(["useModelLogin", bot, provider, login]);
    return { ok: true };
  }

  async removeModelLogin(token, id) {
    botCalls.push(["removeModelLogin", id]);
    return id === "ml_1" ? { ok: true } : { error: "No such sign-in." };
  }

  async meteredBotIds(account) {
    if (pool?.historyUnavailable) throw new Error("history unavailable");
    if (pool?.lateHistory) poolCalls.push({ op: "history", account });
    while (pool?.lateHistory) await new Promise((later) => setTimeout(later, 5));
    return pool?.meteredBotIds?.[account] ?? [];
  }

  async largeFiles(account) {
    if (pool?.largeFiles === "unknown") throw new Error("no such method");
    return pool?.largeFiles?.[account] ?? true;
  }

  async plan(token, botCreatedAt, filesBytes) {
    if (!sessions.has(token)) return { error: "Sign in again: this device's session ended." };
    poolCalls.push({ op: "plan", account: accountOf(token), botCreatedAt, filesBytes });
    return {
      plan: "free", name: "Free", periodEnd: 1, endsAt: null, paymentDue: false, beta: false, usedSeconds: 3600, includedSeconds: 54000,
      running: 3, bots: null, byBot: [], space: null, offers: { plus: true, manage: false },
    };
  }

  async setExtraHours(token, usd) {
    botCalls.push(["setExtraHours", usd]);
    return { ok: true };
  }

  async billingLink(token, returnUrl, what) {
    botCalls.push(["billingLink", returnUrl, what]);
    return { url: "https://polar.test/checkout/ch_1" };
  }

  async permitSetup(machine, text) {
    setupPermits.push([machine, text]);
    const repo = /^\/land-setup\s+([\w.-]+\/[\w.-]+)\s*$/.exec(text.trim())?.[1];
    return repo ? { repo } : null;
  }

  async permits() {
    return setupPermits;
  }

  async deleteBot(sprite, account, bot, session) {
    if ((await this.signedIn(session))?.account !== account) return { error: "Signed out" };
    if (pool.place?.error) return { error: "No placement.", unplaced: true };
    botCalls.push(account === "owner" ? ["delete", sprite] : ["delete", sprite, account, bot]);
    return refuse.has(`delete:${sprite}`) ? { error: "deleting the Sprite: Sprites answered 500" } : { ok: true };
  }

  async refuseBots(keys) {
    refuse.clear();
    for (const key of keys) refuse.add(key);
  }

  async bots() {
    return botCalls;
  }

  async usePool(answers) {
    pool = answers;
    GatewayRpc.prototype.wakeMachine = wakeMachine;
    GatewayRpc.prototype.cancelWake = cancelWake;
    GatewayRpc.prototype.reportMachine = reportMachine;
    GatewayRpc.prototype.machineAwake = machineAwake;
    GatewayRpc.prototype.placeMachine = placeMachine;
    GatewayRpc.prototype.makeMachine = makeMachine;
    GatewayRpc.prototype.machineOptions = machineOptions;
  }

  async clientMachineOptions(token) {
    if (!sessions.has(token)) return { error: "Sign in again: this device's session ended." };
    return pool?.options ?? [FLY];
  }

  async countProgram(account, bot, program) {
    poolCalls.push({ op: "program", account, bot, program });
    if (pool?.unavailable) throw new Error("pool unavailable");
    return pool?.program ?? { ok: true };
  }

  async poolSeen() {
    return poolCalls;
  }

  async slackLinks(token) {
    if (!sessions.has(token)) return { error: "Sign in again: this device's session ended." };
    return slackLinks;
  }

  async slackLink(token, refreshToken) {
    if (!refreshToken.startsWith("xoxe-")) return { error: "Paste the Refresh Token: it starts with xoxe-, not xoxe.xoxp-." };
    const link = { team: "T1", label: "Slack workspace T1", createdAt: 1 };
    slackLinks.splice(0, slackLinks.length, link);
    return link;
  }

  async slackAttach(token, bot, name, team, app) {
    botCalls.push(["slackAttach", bot, name, team]);
    return team === "T1" ? { url: `https://slack.com/oauth/v2/authorize?client_id=C1&state=owner.n1${app ? ".app" : ""}` } : { error: "Link this Slack workspace first." };
  }

  async slackDetach(token, bot) {
    botCalls.push(["slackDetach", bot]);
    return { ok: true };
  }

  async githubLinks(token, bot, app) {
    if (!sessions.has(token)) return { error: "Sign in again: this device's session ended." };
    return { login: githubIdentities.get(bot) ?? ownerLogin, selected: githubIdentities.has(bot), links: [{ installation: 77, label: "cychien" }], installUrl: `https://github.com/apps/bucky/installations/new?state=${bot}${app ? ".app" : ""}` };
  }

  async githubSelect(token, bot, login) {
    if (login !== ownerLogin || githubIdentities.has(bot)) return { error: "Account changed." };
    githubIdentities.set(bot, login);
    return { login, count: 0 };
  }

  async githubRepos(token, installation) {
    return installation === 77 ? [{ id: 501, slug: "cychien/garden", private: true, access: "write" }, { id: 502, slug: "cychien/notes", private: false, access: "read" }] : { error: "Connect that GitHub account first." };
  }

  async githubAttach(token, bot, installation, repos) {
    botCalls.push(["githubAttach", bot, installation, repos]);
    if (repos.length === 0) return { error: "Pick at least one repository." };
    const slugs = { 501: "cychien/garden", 502: "cychien/notes" };
    githubConnections.set(bot, { installation, label: "cychien", repos: repos.map((r) => ({ id: r.id, slug: slugs[r.id], access: r.access })) });
    return { label: "cychien", repos: githubConnections.get(bot).repos };
  }

  async githubConnection(token, bot) {
    return githubConnections.get(bot) ?? null;
  }

  async githubGrants(account, bot) {
    return githubConnections.get(bot)?.repos.map(({ slug, access }) => ({ slug, access })) ?? null;
  }

  async githubAutoMerge(account, bot, repo, number, head) {
    return bot === "brew-site" && repo === "cychien/brew-site" && number === 12 && head === "a".repeat(40);
  }

  async githubCoding(token, bot, repo, id, plan) {
    botCalls.push(["githubCoding", bot, repo, id, plan]);
    return plan ? { state: "ready" } : { state: "enable", branch: "main", protect: true, settings: true };
  }

  async githubOwner() {
    return ownerLogin === null ? null : { login: ownerLogin };
  }

  async githubOwnerLink(token, bot, app) {
    return { url: `https://github.com/login/oauth/authorize?state=${bot}${app ? ".app" : ""}` };
  }

  async signOwnerIn(login) {
    ownerLogin = login;
  }

  async githubDetach(token, bot) {
    botCalls.push(["githubDetach", bot]);
    githubIdentities.delete(bot);
    githubConnections.delete(bot);
    return { ok: true };
  }

  async googleLinks(token, bot, products, app) {
    if (!sessions.has(token)) return { error: "Sign in again: this device's session ended." };
    const scope = products ? `&products=${products.join(",")}` : "";
    return { links: [{ subject: "g-1", label: "ana@example.com", products: ["gmail", "calendar"] }], connectUrl: `https://accounts.google.com/o/oauth2/v2/auth?state=${bot}${app ? ".app" : ""}${scope}` };
  }

  async googleAttach(token, bot, subject, products) {
    botCalls.push(["googleAttach", bot, subject, products]);
    if (products.length === 0) return { error: "Pick at least one of Gmail, Calendar, and Drive." };
    if (products.includes("drive")) return { error: "ana@example.com did not give Bucky Google Drive. Connect Google again and allow it." };
    googleConnections.set(bot, { subject, label: "ana@example.com", products });
    return googleConnections.get(bot);
  }

  async googleConnection(token, bot) {
    return googleConnections.get(bot) ?? null;
  }

  async googleDetach(token, bot) {
    botCalls.push(["googleDetach", bot]);
    googleConnections.delete(bot);
    return { ok: true };
  }

  async reply(account, bot, target, text, handle) {
    replies.push({ account, bot, target, text, handle });
    if (replyFailures > 0) {
      replyFailures -= 1;
      return { error: "ratelimited" };
    }
    return { handle: handle ?? `ts${replies.length}` };
  }

  async replies(fail = 0) {
    replyFailures = fail;
    return replies;
  }

  async restore() {
    replies.length = 0;
    keptKeys.length = 0;
    replyFailures = 0;
    slackLinks.length = 0;
    githubConnections.clear();
    githubIdentities.clear();
    googleConnections.clear();
    ownerLogin = null;
    await this.usePool({ wake: { kind: "waking", generation: 1 } });
    poolCalls.length = 0;
    LIBRARY_HEAD = "b".repeat(40);
    refuse.clear();
    botCalls.length = 0;
    setupPermits.length = 0;
    modelLogins.splice(0, modelLogins.length, CLAUDE_LOGIN);
    revoked.clear();
    sessions.clear();
    sessions.set("cs_phone", "iPhone Safari");
  }

  async spending() {
    return {
      spentUsd: 0.52,
      byVia: { grant: 0.4, ticket: 0.12 },
      grants: [
        { id: "g_1", status: "active", capUsd: 5, spentUsd: 0.4 },
        { id: "g_0", status: "ended", capUsd: 1, spentUsd: 1 },
      ],
    };
  }
}

export default { fetch: () => new Response(null, { status: 404 }) };
