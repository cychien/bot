import type { Credential } from "./connectors/credentials";
import type { Recipe, ConnectorEdit, Outcome as ConnectorOutcome } from "./connectors/recipes";
import type { Hold, LivenessReport, MachineOption, MachineRef, MachineSpec, MadeMachine, Placed, ProviderId, WakeAnswer, WakeReason } from "./machine";
import { SPRITES, isTemplateSprite } from "./machines/sprites";
import { machinePool } from "./machinepool";
// The gateway's service-binding entrypoint: what another of the owner's Workers may ask it, with no public route.
// A Worker reaches it only by naming this class in its own wrangler config (`services: [{ binding, service:
// "gateway", entrypoint: "GatewayRpc" }]`), which only the account's owner can deploy. It holds no logic of
// its own: each method is the function a public route already runs.
import { FOUNDER, accountId, sessionAccount, type AccountId, type BotId, type SignedIn } from "./identity";
import { type SignInRefusal, googleConfigured, googleFinish, googleStart } from "./signin";
import { nextPath } from "./signinText";
import { boundCaller, identify, issueBotToken, machineLocator, revokeBot, runtimeIdentity } from "./tokens";
import { accountPlan, betaRuns } from "./directory";
import { announcementHistory, currentAnnouncement, putAway } from "./announcements";
import type { AnnouncementView, Surface } from "./announcementView";
import { PLANS, type PlanLimits, type PlanView, type PolarPage, type ProgramPermit, periodAt, planView } from "./meter";
import { polarPage } from "./billing";
import { offersTo } from "./polar";
import { WorkerEntrypoint } from "cloudflare:workers";
import { BOT_ID, boxStart, missing } from "./bots";
import { origin, runCall } from "./call";
import type {
  BotAnswer,
  Access,
  ClientCeremony,
  ClientDevice,
  ClientRefusal,
  ClientSignedIn,
  ClientSite,
  CallOutcome,
  Decided,
  GatewayContract,
  GrantAnswer,
  GrantAsk,
  LibraryFile,
  LibraryRefusal,
  LibrarySaved,
  LibraryTree,
  MenuEntry,
  Minted,
  OnBehalf,
  Refusal,
  RpcCaller,
  SpendRange,
  Spending,
} from "./contract";
import type { Env } from "./env";
import { issue } from "./github";
import { SAVE_PURPOSE, changeDigest, commitChange, libraryFile, libraryTree, parseChange } from "./library";
import { grantRequestProblem, ledger } from "./ledger";
import { DecisionError, decideOnDevice } from "./decisions";
import { announce } from "./notices";
import { described } from "./operations";
import { PasskeyError, assertionOptions, register, registrationOptions, verifyAssertion } from "./passkey";
import type { CodingRepository } from "./connector";
import { setupCommand } from "./setup";
import { spending } from "./spending";
import { DEFAULT_BOT, MODEL_PROVIDERS, labelOf, parsePasted, type ModelLoginView, type ModelProvider, type ModelSettings, type SignInAnswer, type SignInStep } from "./modelauth";
import { LINK_TTL_MS, installUrl, ownerSignInUrl, signLinkState, signOwnerState, type InstalledRepo, type LinkState } from "./connectors/github";
import { GOOGLE_PRODUCTS, type GoogleProduct, connectUrl, signGoogleState } from "./connectors/google";
import { sha256 } from "./util";
import { vault } from "./vault";
import { githubDelivered } from "./hooks";
import type { ReplyHandle, ReplyTarget, SlackLinkView } from "./connector";

const APP_SIGN_IN = "app-sign-in";

const linkState = (account: AccountId, bot: string, app: boolean): LinkState => ({ account, bot: bot as BotId, expiresAt: Date.now() + LINK_TTL_MS, ...(app && { app }) });

export class GatewayRpc extends WorkerEntrypoint<Env> implements GatewayContract {
  async installationToken(repo: string, access: Access, caller: RpcCaller): Promise<Minted | Refusal> {
    return issue(this.env, this.ctx, { repo, access }, { machine: caller, session: null, agent: null });
  }

  async identify(token: string) {
    return identify(this.env, token, Date.now());
  }

  async runtimeIdentity(token: string, scope: "tools" | "logs") {
    if (scope !== "tools" && scope !== "logs") return null;
    return runtimeIdentity(this.env, token, scope, Date.now());
  }

  async signedIn(token: string): Promise<SignedIn | null> {
    const account = sessionAccount(token);
    const found = account && (await ledger(this.env, account).clientSession(token));
    return found ? { account: account!, session: found.id, device: found.device } : null;
  }

  async signInMethods(): Promise<{ google: boolean; beta: boolean }> {
    return { google: googleConfigured(this.env), beta: await betaRuns(this.env).catch(() => false) };
  }

  /** Where to send the browser to sign in with Google. `nonce` is the value of the cookie the client set on it. */
  async googleStart(site: ClientSite, ask: { nonce: string; invite: string | null; device: string; next: string }): Promise<{ url: string } | SignInRefusal> {
    if (typeof ask?.nonce !== "string" || ask.nonce.length < 16) throw new Error("invalid_params: nonce");
    const invite = typeof ask.invite === "string" && ask.invite.trim() ? ask.invite.trim().slice(0, 64) : null;
    const device = typeof ask.device === "string" && ask.device.trim() ? ask.device.trim().slice(0, 64) : "device";
    return googleStart(this.env, site.origin, { nonce: ask.nonce, invite, device, next: nextPath(ask.next) }, Date.now());
  }

  /** Google's callback: a session for the account it signs in, and where to go next. */
  async googleFinish(site: ClientSite, back: { code: string; state: string; nonce: string }): Promise<({ session: string; next: string }) | SignInRefusal> {
    const finished = await googleFinish(this.env, site.origin, { code: String(back?.code ?? ""), state: String(back?.state ?? ""), nonce: String(back?.nonce ?? "") }, Date.now());
    if ("reason" in finished) return finished;
    const session = await ledger(this.env, finished.account).createClientSession(finished.device, `cs2.${finished.account}.`);
    console.log(JSON.stringify({ "event.name": "gateway.signed_in", "gateway.account": finished.account, "gateway.provider": "google" }));
    return { session, next: finished.next };
  }

  async appCode(token: string, challenge: string): Promise<{ code: string } | ClientRefusal> {
    const signed = await this.signedIn(token);
    if (!signed) return { error: "Signed out" };
    if (typeof challenge !== "string" || !/^[0-9a-f]{64}$/.test(challenge)) return { error: "Start again from the Bucky app." };
    return { code: `${signed.account}.${await ledger(this.env, signed.account).createChallenge(APP_SIGN_IN, "app", challenge)}` };
  }

  async appSession(code: string, verifier: string, device: string): Promise<ClientSignedIn | ClientRefusal> {
    const [, account, id] = /^(owner|a[a-z2-7]{15})\.(ch_[A-Za-z0-9_-]{16})$/.exec(String(code)) ?? [];
    const book = account && ledger(this.env, accountId(account));
    const asked = book && (await book.takeChallenge(id!, APP_SIGN_IN, "app"));
    if (!asked || asked.challenge !== (await sha256(String(verifier)))) return { error: "That sign-in expired. Start again from the Bucky app." };
    return { session: await book.createClientSession(String(device), `cs2.${account}.`) };
  }

  async machineToken(token: string): Promise<string | null> {
    if (typeof token !== "string" || !token.startsWith("sg_")) return null;
    return ledger(this.env).tokenName(token);
  }

  async operations(): Promise<MenuEntry[]> {
    return described();
  }

  /** The bound Worker vouches for `onBehalf.machine` (it resolved the caller's bot token with `identify`); the
   * ledger records the call under that machine, exactly as if the machine had called over HTTP with its own token. */
  async call(operation: string, task: Record<string, unknown>, onBehalf: OnBehalf, caller: RpcCaller, redeem: string | null): Promise<CallOutcome> {
    return runCall(this.env, this.ctx, origin(this.env, null), operation, task, onBehalf, caller, redeem);
  }

  async decision(id: string, machine: string, account: AccountId = FOUNDER): Promise<Decided | null> {
    const book = ledger(this.env, account);
    const found = id.startsWith("t_") ? await book.ticket(id) : id.startsWith("g_") ? await book.grant(id) : null;
    return found && found.token === machine ? { id: found.id, status: found.status as Decided["status"] } : null;
  }

  /** Throws when the ask is not one the owner could allow (the HTTP route's 400). */
  async requestGrant(ask: GrantAsk, onBehalf: OnBehalf, caller: RpcCaller): Promise<GrantAnswer> {
    const problem = grantRequestProblem(ask.capUsd, ask.basis, []);
    if (problem) throw new Error(`invalid_params: ${problem}`);
    if (typeof ask.run !== "string" || !ask.run.trim()) throw new Error("invalid_params: run must name the run");
    const label = typeof ask.label === "string" && ask.label.trim() ? ask.label.trim() : ask.run.trim();
    const asked = await ledger(this.env, onBehalf.account).requestGrant(onBehalf.machine, ask.run.trim(), label, ask.capUsd, ask.basis.trim(), [], onBehalf.session, onBehalf.credential);
    if (!asked) throw new Error("unauthorized: the bot token this grant was asked with is revoked");
    const { grant, runToken } = asked;
    const approveUrl = `${origin(this.env, null)}/approve/grant/${grant.id}`;
    const notice = { kind: "grant", grant: grant.id, machine: onBehalf.machine, session: onBehalf.session, label, capUsd: ask.capUsd, commands: 0, approveUrl } as const;
    this.ctx.waitUntil(announce(this.env, notice, onBehalf.account));
    console.log(JSON.stringify({ "event.name": "gateway.grant_requested", "gateway.token": onBehalf.machine, "gateway.caller": caller, "gateway.grant": grant.id }));
    return { grant: grant.id, runToken, status: "pending", approveUrl };
  }

  async spending(range: SpendRange, account: AccountId = FOUNDER): Promise<Spending> {
    return spending(this.env, range, account);
  }

  async clientEnrollOptions(site: ClientSite, code: string): Promise<ClientCeremony | ClientRefusal> {
    const book = ledger(this.env);
    if (typeof code !== "string" || !(await book.takeEnrollCode(code))) return { error: "That code is wrong or expired. Make a new one on the gateway's admin page." };
    return refusing(() => registrationOptions(book, site, "owner", "client", "client-register"));
  }

  async clientEnroll(site: ClientSite, challengeId: string, response: unknown, device: string): Promise<ClientSignedIn | ClientRefusal> {
    const book = ledger(this.env);
    return refusing(async () => {
      await register(book, site, String(challengeId), response as never, "client-register");
      return { session: await book.createClientSession(String(device)) };
    });
  }

  async clientSignInOptions(site: ClientSite): Promise<ClientCeremony | ClientRefusal> {
    return refusing(() => assertionOptions(ledger(this.env), site, "client-sign-in", site.origin));
  }

  async clientSignIn(site: ClientSite, challengeId: string, response: unknown, device: string): Promise<ClientSignedIn | ClientRefusal> {
    const book = ledger(this.env);
    return refusing(async () => {
      await verifyAssertion(book, site, String(challengeId), "client-sign-in", site.origin, response as never);
      return { session: await book.createClientSession(String(device)) };
    });
  }

  async clientSession(token: string): Promise<ClientDevice | null> {
    if (sessionAccount(token) !== FOUNDER) return null;
    const found = await ledger(this.env).clientSession(token);
    return found && { id: found.id, device: found.device };
  }

  async clientSignOut(token: string): Promise<void> {
    const account = sessionAccount(token);
    if (account) await ledger(this.env, account).endClientSession(token);
  }

  async decide(token: string, id: string, decision: string): Promise<{ status: string } | ClientRefusal> {
    return refusing(async () => {
      const account = sessionAccount(token);
      const book = account && ledger(this.env, account);
      const session = book ? await book.clientSession(token) : null;
      if (!book || !session) return { error: "Sign in again: this device's session ended." };
      const decided = await decideOnDevice(book, String(id), String(decision), session.device);
      await announce(this.env, decided, account!);
      return { status: decided.status };
    });
  }

  async libraryTree(token: string): Promise<LibraryTree | LibraryRefusal> {
    if (!(await this.device(token))) return SIGNED_OUT;
    return libraryTree(this.env);
  }

  async libraryFile(token: string, path: string, sha: string): Promise<LibraryFile | LibraryRefusal> {
    if (!(await this.device(token))) return SIGNED_OUT;
    return libraryFile(this.env, String(path), String(sha));
  }

  async librarySaveOptions(site: ClientSite, token: string, change: unknown): Promise<ClientCeremony | LibraryRefusal> {
    if (!(await this.device(token))) return SIGNED_OUT;
    const parsed = parseChange(change);
    if (typeof parsed === "string") return { error: parsed };
    return refusing(async () => assertionOptions(ledger(this.env), site, SAVE_PURPOSE, "library", { digest: await changeDigest(parsed) }));
  }

  async librarySave(site: ClientSite, token: string, challengeId: string, response: unknown, change: unknown): Promise<LibrarySaved | LibraryRefusal> {
    const device = await this.device(token);
    if (!device) return SIGNED_OUT;
    const parsed = parseChange(change);
    if (typeof parsed === "string") return { error: parsed };
    const verified = await refusing(() => verifyAssertion(ledger(this.env), site, String(challengeId), SAVE_PURPOSE, "library", response as never));
    if ("error" in verified) return verified;
    if ((verified.data as { digest?: unknown }).digest !== (await changeDigest(parsed))) return { error: "The passkey approved a different change; save again." };
    const saved = await commitChange(this.env, parsed, device);
    console.log(JSON.stringify({ "event.name": "gateway.library_saved", "gateway.device": device, "gateway.ok": !("error" in saved), "github.commit": "commit" in saved ? saved.commit : null }));
    return saved;
  }

  private async device(token: string): Promise<string | null> {
    if (sessionAccount(token) !== FOUNDER) return null;
    return (await ledger(this.env).clientSession(token))?.device ?? null;
  }

  async permitSetup(machine: string, text: string): Promise<{ repo: string } | null> {
    const repo = typeof text === "string" ? setupCommand(text) : null;
    if (!repo || typeof machine !== "string" || !machine) return null;
    const slug = `${repo.owner}/${repo.name}`;
    await ledger(this.env).permitSetup(machine, slug, Date.now());
    console.log(JSON.stringify({ "event.name": "gateway.setup_permitted", "gateway.token": machine, "github.repository": slug }));
    return { repo: slug };
  }

  async wakeMachine(account: AccountId, bot: BotId, machine: MachineRef, why: WakeReason, warm: string | null): Promise<WakeAnswer> {
    return machinePool(this.env).wakeOwned({ account, bot }, machine.name, why, warm);
  }

  async cancelWake(account: AccountId, bot: BotId, machine: MachineRef): Promise<void> {
    await machinePool(this.env).cancelWake({ account, bot }, machine.name);
  }

  async reportMachine(account: AccountId, bot: BotId, machine: MachineRef, report: LivenessReport): Promise<Hold> {
    return machinePool(this.env).reportOwned({ account, bot }, machine.name, report);
  }

  async machineAwake(account: AccountId, bot: BotId, machine: MachineRef): Promise<void> {
    await machinePool(this.env).machineAwake({ account, bot }, machine.name);
  }

  async countProgram(account: AccountId, bot: BotId, program: string): Promise<ProgramPermit> {
    return ledger(this.env, account).program(account, bot, program, Date.now());
  }

  async countToolProgram(onBehalf: OnBehalf, program: string): Promise<ProgramPermit> {
    const caller = await boundCaller(this.env, onBehalf);
    return caller?.kind === "bot" ? this.countProgram(caller.who.account, caller.who.bot, program) : { ok: true };
  }

  async placeMachine(account: AccountId, bot: BotId, preferred: string, provider: ProviderId, session: string): Promise<Placed> {
    const device = await this.signedIn(session);
    if (!device || device.account !== account) return SIGNED_OUT;
    if (provider !== SPRITES || typeof preferred !== "string") return { error: "Invalid provider." };
    if (typeof bot !== "string" || !BOT_ID.test(bot)) return { error: "A bot's id is 1-24 lowercase letters, digits, and single dashes." };
    const unset = missing(this.env);
    if (unset) return { error: unset };
    const name = account === FOUNDER ? `bot-${bot}` : preferred;
    if (preferred.startsWith("spare-")) {
      const machine = await machinePool(this.env).ownedMachine({ account, bot }, preferred);
      return machine ? { machine } : { error: "Invalid machine." };
    }
    if (isTemplateSprite(this.env, name) || (account !== FOUNDER && !/^bot-[a-z2-7]{12}$/.test(name))) return { error: "Invalid machine." };
    return machinePool(this.env).placeMachine({ account, bot }, name, provider, (await this.#planOf(account)).bots);
  }

  async machineOptions(account: AccountId): Promise<MachineOption[]> {
    return machinePool(this.env).options(account, await this.#planOf(account));
  }

  async #planOf(account: AccountId): Promise<PlanLimits> {
    return PLANS[periodAt(await accountPlan(this.env, account), Date.now()).plan];
  }

  async clientMachineOptions(token: string): Promise<MachineOption[] | ClientRefusal> {
    const who = await this.signedIn(token);
    if (!who) return SIGNED_OUT;
    return this.machineOptions(who.account);
  }

  /** The placed machine's first start, with a fresh bot token named after it (an earlier one is revoked). */
  async makeMachine(account: AccountId, bot: BotId, machine: MachineRef, spec: MachineSpec, session: string | null): Promise<MadeMachine> {
    const denied = { error: "provider", message: "This machine start is not authorized." } as const;
    if (session !== null) {
      const device = await this.signedIn(session);
      if (!device || device.account !== account) return denied;
    }
    const pool = machinePool(this.env);
    const ref = await pool.ownedMachine({ account, bot }, machine.name);
    if (!ref || ref.origin !== machine.origin || ref.provider !== machine.provider || ref.cell !== machine.cell) return denied;
    const start = session === null ? await pool.resumeStart({ account, bot }, ref.name) : spec;
    if (!start) return denied;
    const token = await this.#machineBotToken(account, bot, ref.name);
    if (typeof token !== "string") return token;
    return pool.makeMachine({ account, bot }, ref, start, token, boxStart(this.env, ref.name, ref.origin, bot));
  }

  async #machineBotToken(account: AccountId, bot: BotId, machine: string): Promise<string | Extract<MadeMachine, { error: string }>> {
    if (account === FOUNDER) {
      const book = ledger(this.env);
      if ((await book.tokens()).some((t) => t.name === machine)) await book.revokeToken(machine);
      if (this.env.MACHINE_SESSIONS !== "1") return book.createToken(machine, bot);
    }
    if (!this.env.TOKEN_KEYS) return { error: "provider", message: "The gateway has no TOKEN_KEYS, so it cannot issue this bot's token." };
    const issued = await issueBotToken(this.env, { account, bot });
    return this.env.MACHINE_SESSIONS === "1" ? machineLocator(this.env, { account, bot }, issued.epoch, machine) : issued.token;
  }

  async deleteBot(sprite: string, account: AccountId, bot: BotId, session: string): Promise<BotAnswer> {
    const device = await this.signedIn(session);
    if (!device || device.account !== account) return SIGNED_OUT;
    const pool = machinePool(this.env);
    const ref = await pool.ownedMachine({ account, bot }, sprite, true);
    if (!ref) return { error: "This machine does not belong to this bot.", unplaced: true };
    if (!/^(bot|project|spare)-/.test(sprite) || isTemplateSprite(this.env, sprite)) return { error: "Invalid machine." };
    if (account === FOUNDER) await ledger(this.env).revokeToken(sprite);
    await revokeBot(this.env, { account, bot });
    await pool.destroyOwned({ account, bot }, sprite);
    return { ok: true };
  }

  async meteredBotIds(account: AccountId): Promise<string[]> {
    return ledger(this.env, account).meteredBotIds();
  }

  async largeFiles(account: AccountId): Promise<boolean> {
    return (await this.#planOf(account)).largeFiles;
  }

  async plan(token: string, botCreatedAt?: Record<string, number>, filesBytes = 0): Promise<PlanView | ClientRefusal> {
    const who = await this.signedIn(token);
    if (!who) return SIGNED_OUT;
    const now = Date.now();
    const [account, state] = await Promise.all([accountPlan(this.env, who.account), ledger(this.env, who.account).meterState(who.account, now, botCreatedAt, filesBytes)]);
    return planView(state, account ?? { endsAt: null, paymentDue: false, beta: false, extraMostUsd: 0 }, offersTo(this.env, account, now), now);
  }

  async setExtraHours(token: string, usd: number): Promise<{ ok: true } | ClientRefusal> {
    const who = await this.signedIn(token);
    if (!who) return SIGNED_OUT;
    return ledger(this.env, who.account).setExtra(who.account, usd, Date.now());
  }

  async announcement(token: string, on: Surface): Promise<{ announcement: AnnouncementView | null } | ClientRefusal> {
    const who = await this.signedIn(token);
    return who ? { announcement: await currentAnnouncement(this.env, who.account, on, Date.now()) } : SIGNED_OUT;
  }

  async announcements(token: string, on: Surface): Promise<{ announcements: AnnouncementView[] } | ClientRefusal> {
    const who = await this.signedIn(token);
    return who ? { announcements: await announcementHistory(this.env, who.account, on) } : SIGNED_OUT;
  }

  async putAnnouncementAway(token: string, id: number): Promise<{ ok: true } | ClientRefusal> {
    const who = await this.signedIn(token);
    if (!who) return SIGNED_OUT;
    await putAway(this.env, who.account, id, Date.now());
    return { ok: true };
  }

  async billingLink(token: string, returnUrl: string, what: PolarPage = "plus"): Promise<{ url: string } | ClientRefusal> {
    const who = await this.signedIn(token);
    if (!who) return SIGNED_OUT;
    if (!["plus", "manage"].includes(what)) return { error: "Nothing like that is for sale." };
    if (!/^https?:\/\//.test(String(returnUrl))) return { error: "No page to come back to." };
    return polarPage(this.env, who.account, what, returnUrl);
  }

  async modelSettings(token: string): Promise<ModelSettings | ClientRefusal> {
    const who = await this.signedIn(token);
    return who ? vault(this.env, who.account).modelSettings() : SIGNED_OUT;
  }

  async addModelKey(token: string, provider: ModelProvider, value: string): Promise<ModelLoginView | ClientRefusal> {
    const who = await this.signedIn(token);
    if (!who) return SIGNED_OUT;
    if (!MODEL_PROVIDERS.includes(provider)) return { error: "No such model provider." };
    const secret = parsePasted(provider, String(value ?? ""));
    if ("error" in secret) return secret;
    const added = await vault(this.env, who.account).putModelLogin(who.account, secret, labelOf(secret));
    console.log(JSON.stringify({ "event.name": "gateway.model_login_added", "gateway.provider": provider, "gateway.kind": secret.kind }));
    return added;
  }

  async addModelSignIn(token: string, provider: ModelProvider, step: SignInStep): Promise<SignInAnswer> {
    const who = await this.signedIn(token);
    if (!who) return SIGNED_OUT;
    if (provider !== "openai") return { error: "Sign in to Claude with the token `claude setup-token` prints." };
    const box = vault(this.env, who.account);
    if (step && "start" in step) return box.chatgptStart(who.account);
    if (step && typeof step.finish === "string") return box.chatgptFinish(who.account, step.finish);
    return { error: "Start the sign-in, then finish it with its poll handle." };
  }

  async useModelLogin(token: string, bot: string | null, provider: ModelProvider, login: string | null): Promise<{ ok: true } | ClientRefusal> {
    const who = await this.signedIn(token);
    if (!who) return SIGNED_OUT;
    return vault(this.env, who.account).useModelLogin(bot === null ? DEFAULT_BOT : (bot as BotId), provider, login === null ? null : String(login));
  }

  async editConnector(token: string, bot: string, id: string, edit: ConnectorEdit) {
    const who = await this.signedIn(token);
    if (!who) return SIGNED_OUT;
    if (!BOT_ID.test(bot)) return { error: "No such bot." };
    return vault(this.env, who.account).editConnector(who.account, bot as BotId, id, edit);
  }

  async keepConnector(account: AccountId, bot: BotId, id: string, recipe: Recipe, secret: Credential): Promise<{ ok: true } | { error: string }> {
    return vault(this.env, account).editConnector(account, bot, id, { op: "connect", recipe, secret });
  }

  async readConnector(account: AccountId, bot: BotId, id: string, operation: string, input: Record<string, unknown>, recipe: Recipe): Promise<ConnectorOutcome> {
    return vault(this.env, account).readConnector(account, bot, id, operation, input, recipe);
  }

  async callConnector(account: AccountId, bot: BotId, id: string, operation: string, input: Record<string, unknown>): Promise<ConnectorOutcome> {
    return vault(this.env, account).callConnector(account, bot, id, operation, input);
  }

  async slackLinks(token: string): Promise<SlackLinkView[] | ClientRefusal> {
    const who = await this.signedIn(token);
    return who ? vault(this.env, who.account).slackLinks(who.account) : SIGNED_OUT;
  }

  async slackLink(token: string, refreshToken: string, replaceForBot?: string): Promise<SlackLinkView | ClientRefusal> {
    const who = await this.signedIn(token);
    if (!who) return SIGNED_OUT;
    if (replaceForBot !== undefined && !BOT_ID.test(replaceForBot)) return { error: "No such bot." };
    if (!/^xoxe-\S+$/.test(String(refreshToken ?? "").trim())) return { error: "Paste the Refresh Token: it starts with xoxe-, not xoxe.xoxp-." };
    const linked = await vault(this.env, who.account).slackLink(who.account, String(refreshToken), replaceForBot as BotId | undefined);
    console.log(JSON.stringify({ "event.name": "gateway.slack_linked", "gateway.ok": !("error" in linked) }));
    return linked;
  }

  async slackAttach(token: string, bot: string, name: string, team: string, app = false): Promise<{ url: string } | ClientRefusal> {
    const who = await this.signedIn(token);
    if (!who) return SIGNED_OUT;
    if (!BOT_ID.test(bot)) return { error: "No such bot." };
    const origin = this.env.SLACK_CALLBACK_ORIGIN ?? this.env.GATEWAY_ORIGIN;
    if (!origin) return { error: "This gateway has no public address (GATEWAY_ORIGIN), so Slack cannot reach it." };
    return vault(this.env, who.account).slackAttach(who.account, bot as BotId, String(name).trim() || bot, String(team), origin, app);
  }

  async slackDetach(token: string, bot: string): Promise<{ ok: true } | ClientRefusal> {
    const who = await this.signedIn(token);
    if (!who) return SIGNED_OUT;
    if (!BOT_ID.test(bot)) return { error: "No such bot." };
    return vault(this.env, who.account).slackDetach(who.account, bot as BotId);
  }

  async githubGrants(account: AccountId, bot: BotId) {
    const scope = await vault(this.env, account).githubScope(account, bot, null);
    return scope?.repos.map(({ slug, access }) => ({ slug, access })) ?? null;
  }

  async githubAutoMerge(account: AccountId, bot: BotId, repo: string, number: number, head: string) {
    return vault(this.env, account).automaticPull(bot, repo, number, head);
  }

  async githubLinks(token: string, bot: string, app = false) {
    const who = await this.signedIn(token);
    if (!who) return SIGNED_OUT;
    if (!BOT_ID.test(bot)) return { error: "No such bot." };
    const settings = await vault(this.env, who.account).githubSettings(bot as BotId);
    const state = this.env.STATE_KEY ? await signLinkState(this.env, linkState(who.account, bot, app)) : null;
    return { ...settings, installUrl: state ? installUrl(this.env, state) : null };
  }

  /** The owner's own GitHub sign-in, as their login, or null. */
  async githubOwner(token: string): Promise<{ login: string } | null | ClientRefusal> {
    const who = await this.signedIn(token);
    if (!who) return SIGNED_OUT;
    return vault(this.env, who.account).ownerGithub();
  }

  /** Where the owner signs in to GitHub as themselves, coming back to `bot`'s settings. */
  async githubOwnerLink(token: string, bot: string, app = false): Promise<{ url: string } | ClientRefusal> {
    const who = await this.signedIn(token);
    if (!who) return SIGNED_OUT;
    if (!BOT_ID.test(bot) || !this.env.STATE_KEY) return { error: "No such bot." };
    const state = await signOwnerState(this.env, linkState(who.account, bot, app));
    const url = ownerSignInUrl(this.env, this.env.GATEWAY_ORIGIN ?? "", state);
    return url ? { url } : { error: "This Bucky has no GitHub sign-in." };
  }

  async githubSelect(token: string, bot: string, login: string) {
    const who = await this.signedIn(token);
    if (!who) return SIGNED_OUT;
    if (!BOT_ID.test(bot)) return { error: "No such bot." };
    return vault(this.env, who.account).githubSelect(bot as BotId, login);
  }

  async githubRepos(token: string, installation: number, bot?: string): Promise<InstalledRepo[] | ClientRefusal> {
    const who = await this.signedIn(token);
    if (!who) return SIGNED_OUT;
    if (!Number.isSafeInteger(installation)) return { error: "No such installation." };
    if (bot !== undefined && !BOT_ID.test(bot)) return { error: "No such bot." };
    return vault(this.env, who.account).githubRepos(who.account, installation, bot as BotId | undefined);
  }

  async githubAttach(token: string, bot: string, installation: number, repos: { id: number; access: "read" | "write" }[], login?: string) {
    const who = await this.signedIn(token);
    if (!who) return SIGNED_OUT;
    if (!BOT_ID.test(bot)) return { error: "No such bot." };
    if (!Number.isSafeInteger(installation) || !Array.isArray(repos) || !repos.every((r) => Number.isSafeInteger(r?.id) && (r.access === "read" || r.access === "write"))) {
      return { error: "Pick repositories, each read or write." };
    }
    const done = await vault(this.env, who.account).githubAttach(who.account, bot as BotId, installation, repos.map(({ id, access }) => ({ id, access })), login);
    return "error" in done ? done : { label: done.label, repos: done.repos };
  }

  async githubConnection(token: string, bot: string) {
    const who = await this.signedIn(token);
    if (!who) return SIGNED_OUT;
    if (!BOT_ID.test(bot)) return { error: "No such bot." };
    return vault(this.env, who.account).githubConnection(who.account, bot as BotId);
  }

  async githubCoding(token: string, bot: string, repo: string, id: number, plan: Extract<CodingRepository, { state: "enable" }> | null) {
    const who = await this.signedIn(token);
    if (!who) return SIGNED_OUT;
    if (!BOT_ID.test(bot) || !Number.isSafeInteger(id) || id < 1) return { error: "Select a repository." };
    if (plan !== null && (plan?.state !== "enable" || typeof plan.branch !== "string" || typeof plan.protect !== "boolean" || typeof plan.settings !== "boolean" || (plan.refresh !== undefined && typeof plan.refresh !== "boolean"))) {
      return { error: "Check repository settings before enabling." };
    }
    return vault(this.env, who.account).githubCoding(who.account, bot as BotId, repo, id, plan);
  }

  async githubDetach(token: string, bot: string): Promise<{ ok: true } | ClientRefusal> {
    const who = await this.signedIn(token);
    if (!who) return SIGNED_OUT;
    if (!BOT_ID.test(bot)) return { error: "No such bot." };
    return vault(this.env, who.account).githubDetach(bot as BotId);
  }

  async googleLinks(token: string, bot: string, products: string[] = [...GOOGLE_PRODUCTS], app = false): Promise<{ links: { subject: string; label: string; products: string[] }[]; connectUrl: string | null } | ClientRefusal> {
    const who = await this.signedIn(token);
    if (!who) return SIGNED_OUT;
    if (!BOT_ID.test(bot)) return { error: "No such bot." };
    if (!isProducts(products) || products.length === 0) return { error: "Pick Gmail, Calendar, or Drive." };
    const links = await vault(this.env, who.account).googleLinks(who.account);
    if (!this.env.STATE_KEY || !this.env.GATEWAY_ORIGIN) return { links, connectUrl: null };
    const state = await signGoogleState(this.env, linkState(who.account, bot, app));
    return { links, connectUrl: connectUrl(this.env, this.env.GATEWAY_ORIGIN, state, products) };
  }

  async googleAttach(token: string, bot: string, subject: string, products: string[]) {
    const who = await this.signedIn(token);
    if (!who) return SIGNED_OUT;
    if (!BOT_ID.test(bot)) return { error: "No such bot." };
    if (typeof subject !== "string" || !isProducts(products)) return { error: "Pick Gmail, Calendar, or Drive." };
    return vault(this.env, who.account).googleAttach(who.account, bot as BotId, subject, products);
  }

  async googleConnection(token: string, bot: string) {
    const who = await this.signedIn(token);
    if (!who) return SIGNED_OUT;
    if (!BOT_ID.test(bot)) return { error: "No such bot." };
    return vault(this.env, who.account).googleConnection(who.account, bot as BotId);
  }

  async googleDetach(token: string, bot: string): Promise<{ ok: true } | ClientRefusal> {
    const who = await this.signedIn(token);
    if (!who) return SIGNED_OUT;
    if (!BOT_ID.test(bot)) return { error: "No such bot." };
    return vault(this.env, who.account).googleDetach(who.account, bot as BotId);
  }

  async githubEvent(event: string, delivery: string, body: string): Promise<{ bots: number }> {
    return githubDelivered(this.env, event, delivery, body, Date.now());
  }

  async reply(account: AccountId, bot: BotId, target: ReplyTarget, text: string, handle: ReplyHandle | null): Promise<{ handle: ReplyHandle } | { error: string }> {
    if (target.connection !== "slack") return { error: `No connector replies through ${target.connection}.` };
    return vault(this.env, accountId(account)).slackReply(account, bot, target.ref, text, handle);
  }

  async removeModelLogin(token: string, id: string): Promise<{ ok: true } | ClientRefusal> {
    const who = await this.signedIn(token);
    if (!who) return SIGNED_OUT;
    return (await vault(this.env, who.account).removeModelLogin(String(id))) ? { ok: true } : { error: "No such sign-in." };
  }
}

const SIGNED_OUT: LibraryRefusal = { error: "Sign in again: this device's session ended." };

/** A ceremony that fails for a reason the owner can act on answers it; anything else is the gateway's own failure. */
async function refusing<T>(run: () => Promise<T>): Promise<T | ClientRefusal> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof PasskeyError || error instanceof DecisionError) return { error: error.message };
    throw error;
  }
}

function isProducts(products: unknown): products is GoogleProduct[] {
  return Array.isArray(products) && products.every((p) => GOOGLE_PRODUCTS.includes(p as GoogleProduct));
}
