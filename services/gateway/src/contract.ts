import type { AnnouncementView, Surface } from "./announcementView";
import type { Credential } from "./connectors/credentials";
import type { Recipe, ConnectorEdit, Outcome as ConnectorOutcome } from "./connectors/recipes";
import type { PlanView, PolarPage, ProgramPermit } from "./meter";
import type { Hold, LivenessReport, MachineOption, MachineRef, MachineSpec, MadeMachine, Placed, ProviderId, WakeAnswer, WakeReason } from "./machine";
import type { AccountId, BotId, Identity, SignedIn } from "./identity";
import type { GithubContract, GoogleContract, SlackContract } from "./connector";
import type { SignInRefusal } from "./signinText";
export type { SignInRefusal };
import type { ModelLoginView, ModelProvider, ModelSettings, SignInAnswer, SignInStep } from "./modelauth";

export type Access = "read" | "write";
export type Level = "read" | "write";

/** What a caller gets back. `bot` is the App's login (`<slug>[bot]`), which land uses to know its own comments. */
export interface Minted {
  token: string;
  expires_at: string;
  bot: string;
  repo: string;
  access: Access;
  permissions: Readonly<Record<string, Level>>;
}

export type Refusal =
  | { status: 400; error: "invalid_params"; message: string }
  | { status: 403; error: "not_permitted"; message: string }
  | { status: 404; error: "not_installed"; message: string }
  | { status: 409; error: "not_gated" | "already_gated" | "stale_head" | "closed"; message: string }
  | { status: 502; error: "upstream_unreachable" | "upstream_error"; message: string }
  | { status: 503; error: "not_configured"; message: string };

/** The Workers allowed to bind the gateway, by the name their calls are recorded under. */
export type RpcCaller = "relay" | "tools" | "chat";

/** Who a call is made for. `machine` is the name of the bot token the caller authenticated with (the machine Claude
 * Code runs on), never a name the caller made up: the bound Worker resolved it with `identify` first. */
export interface OnBehalf {
  account?: AccountId;
  machine: string;
  /** SHA-256 (hex) of that bot token. The ledger refuses a call or grant ask whose credential is not a live token named
   * `machine`, so a revoked token cannot spend through a Worker that cached it, nor through a token reissued under its
   * name. */
  credential: string;
  session: string | null;
  agent: string | null;
  /** The run token of a grant the caller holds. Tools keeps it in Cloudflare; the machine never sees it. */
  runToken: string | null;
}

/** One parameter of a menu operation, described for a model: the check's own message is the description. */
export interface Param {
  name: string;
  required: boolean;
  description: string;
}

/** One operation of the closed menu, as a bound Worker shows it. Prices stay the gateway's: `pricing` is prose. */
export interface MenuEntry {
  name: string;
  provider: string;
  method: "GET" | "POST";
  summary: string;
  pricing: string;
  params: readonly Param[];
}

export interface GrantView {
  id: string;
  status: "pending" | "active" | "ended";
  capUsd: number;
  spentUsd: number;
}

/** What one call came to. Exactly one ledger decision was made for it (`Ledger.begin`), whichever transport asked:
 * the HTTP route maps this to status codes, the RPC returns it as is.
 *
 * - done: the upstream answered (ok or not); a charge was reserved and is settled after the answer.
 * - held: nothing ran; a ticket waits for the owner's passkey. The same call again redeems it once approved.
 * - denied: the owner denied this exact request; it stays denied for the ticket's lifetime.
 * - refused: the request never reached the ledger (unknown operation, bad params, no credentials), its bot token is
 *   revoked, the redeemed ticket does not match, or the connection to the upstream failed before the request was sent;
 *   nothing ran or was charged.
 * - uncertain: the request was sent and its answer was lost (a reset or a timeout after sending). The provider may have
 *   run it, so the reservation stays charged at the estimate, the `gateway.call` row records `ok = null`, and nobody
 *   sends it again automatically: the caller learns that it may have run and decides. */
export type CallOutcome =
  | {
      kind: "done";
      ok: boolean;
      status: number;
      /** The upstream's JSON, parsed; its text when it was not JSON. */
      body: unknown;
      charge: string;
      via: "free" | "grant" | "ticket";
      estimateUsd: number;
      chargedUsd: number | null;
    }
  | { kind: "held"; ticket: string; operation: string; priceUsd: number; approveUrl: string; grant: GrantView | null; message: string }
  | { kind: "denied"; ticket: string; operation: string; message: string }
  | { kind: "uncertain"; charge: string; operation: string; estimateUsd: number; message: string }
  | {
      kind: "refused";
      error: "unknown_operation" | "invalid_params" | "not_configured" | "not_connected" | "unauthorized" | "upstream_unreachable" | "ticket_mismatch" | "needs_owner";
      message: string;
      problems: readonly string[];
    };

/** A ticket's or a grant's state, for the machine that asked for it. */
export interface Decided {
  id: string;
  status: "pending" | "approved" | "denied" | "used" | "expired" | "active" | "ended";
}

export interface GrantAsk {
  run: string;
  label: string;
  capUsd: number;
  basis: string;
}

export interface GrantAnswer {
  grant: string;
  runToken: string;
  status: "pending";
  approveUrl: string;
}

export interface SpendRange {
  /** Epoch milliseconds, inclusive. */
  since: number;
  /** Epoch milliseconds, exclusive. */
  until: number;
}

/** What the ledger charged over a range (reservations counted at their estimate, as every cap counts them) and the
 * grants still open. Model usage and call counts are telemetry's (`TelemetryContract.usage`). */
export interface Spending {
  spentUsd: number;
  byVia: { grant: number; ticket: number };
  grants: readonly GrantView[];
}

/** What the gateway tells the owner: an approval to give, and a decision made. Every approval request comes from the
 * ledger, whichever path asked (a skill script over HTTP, tools over RPC), so this is the one place notices start. They go
 * to chat, where `session` (or the asking machine) picks the bot whose chat shows the card. */
export type Notice =
  | { kind: "ticket"; ticket: string; machine: string; session: string | null; operation: string; priceUsd: number; detail: string; approveUrl: string }
  | { kind: "grant"; grant: string; machine: string; session: string | null; label: string; capUsd: number; commands: number; approveUrl: string }
  | { kind: "decided"; id: string; status: "approved" | "denied" | "active" | "ended"; session: string | null };

/** Implemented by chat's `ChatRpc`, bound as `NOTICES`. A notice that fails to deliver never
 * fails the gateway's own work. */
export interface NoticeSink {
  notice(notice: Notice, account?: AccountId): Promise<void>;
}

/** Where the owner's chat client runs: its origin and the RP ID its passkeys are scoped to. The bound chat Worker names
 * it from its own config. */
export interface ClientSite {
  origin: string;
  rpID: string;
}

/** A WebAuthn ceremony the client's page runs: `options` go to `navigator.credentials`, the answer comes back with
 * `challengeId`. */
export interface ClientCeremony {
  challengeId: string;
  options: unknown;
}

export type ClientRefusal = { error: string };
export type { ModelLoginView, ModelProvider, ModelSettings, SignInAnswer, SignInStep } from "./modelauth";

/** A file of the owner's library: the global AGENTS.md or a file inside a skill, at one commit. */
export interface LibraryEntry {
  path: string;
  sha: string;
  size: number;
}
export interface LibraryTree {
  commit: string;
  repo: string;
  files: LibraryEntry[];
}
/** A file's text, or null for one that is not UTF-8. */
export interface LibraryFile {
  path: string;
  sha: string;
  text: string | null;
}
/** One save: files written whole and files deleted, on top of the commit the edit started from. */
export interface LibraryChange {
  base: string;
  writes: { path: string; text: string }[];
  deletes: string[];
}
export interface LibrarySaved {
  commit: string;
}
/** `conflict` says a file changed since the edit started, so the client reloads it instead of retrying. */
export type LibraryRefusal = { error: string; conflict?: true };

/** A signed-in client device. `session` is the token the device keeps in its cookie; the gateway keeps its hash. */
export type ClientSignedIn = { session: string };

/** A bot's Sprite made or deleted, or why not, in words for the owner. */
export type BotAnswer = { ok: true } | { error: string; unplaced?: true };

export interface ClientDevice {
  id: string;
  device: string;
}

export interface GatewayContract extends SlackContract, GithubContract, GoogleContract {
  editConnector(token: string, bot: string, id: string, edit: ConnectorEdit): Promise<{ ok: true } | { error: string }>;
  /** Keeps a key that the bot made for itself, where `editConnector` takes the owner's. */
  keepConnector(account: AccountId, bot: BotId, id: string, recipe: Recipe, secret: Credential): Promise<{ ok: true } | { error: string }>;
  readConnector(account: AccountId, bot: BotId, id: string, operation: string, input: Record<string, unknown>, recipe: Recipe): Promise<ConnectorOutcome>;
  callConnector(account: AccountId, bot: BotId, id: string, operation: string, input: Record<string, unknown>): Promise<ConnectorOutcome>;
  /** One installation token for one repository, decided exactly as `POST /v1/github/installation-token` decides it:
   * the same request check, the same two permission sets, the same gate check on every write. */
  installationToken(repo: string, access: Access, caller: RpcCaller): Promise<Minted | Refusal>;
  /** The name of the machine this token was issued to, or null when the gateway issued no such token or revoked it. */
  identify(token: string): Promise<Identity | null>;
  runtimeIdentity(token: string, scope: "tools" | "logs"): Promise<(Identity & { credential: string }) | null>;
  signedIn(token: string): Promise<SignedIn | null>;
  /** Which sign-in methods the client may offer, and whether the beta runs. */
  signInMethods(): Promise<{ google: boolean; beta: boolean }>;
  googleStart(site: ClientSite, ask: { nonce: string; invite: string | null; device: string; next: string }): Promise<{ url: string } | SignInRefusal>;
  googleFinish(site: ClientSite, back: { code: string; state: string; nonce: string }): Promise<{ session: string; next: string } | SignInRefusal>;
  /** Signs the Bucky app on the owner's computer in from a browser that is: a code, good once and for minutes, that only
   * the app can turn into a session of its own, with the secret whose SHA-256 is `challenge`. */
  appCode(token: string, challenge: string): Promise<{ code: string } | ClientRefusal>;
  appSession(code: string, verifier: string, device: string): Promise<ClientSignedIn | ClientRefusal>;
  machineToken(token: string): Promise<string | null>;
  /** The menu, as `GET /v1/operations` shows it, with each parameter described. */
  operations(): Promise<MenuEntry[]>;
  /** One menu operation, decided and run exactly as `POST /v1/<provider>/<operation>` runs it (same validation, price,
   * ledger decision, upstream call, charge, `gateway.call` row), recorded under `onBehalf.machine`.
   *
   * `redeem` names the ticket an earlier `held` outcome returned for this same request: the call then runs only by
   * using that ticket (approved, issued to `onBehalf.machine`, same request hash), never another approval and never a
   * grant, and answers `refused ticket_mismatch` otherwise. Tickets opened over RPC are bound: only an explicit
   * `redeem` uses them, so an identical request from another path cannot consume an approval a paused execution waits
   * on. */
  call(operation: string, task: Record<string, unknown>, onBehalf: OnBehalf, caller: RpcCaller, redeem: string | null): Promise<CallOutcome>;
  /** A ticket's or grant's state, or null when `machine` did not ask for it. */
  decision(id: string, machine: string, account?: AccountId): Promise<Decided | null>;
  /** A run grant asked for on a session's behalf, as `POST /v1/grants` asks; the owner allows it with a passkey. Throws
   * `invalid_params: ...` for an ask the owner could not allow and `unauthorized: ...` for a revoked credential. */
  requestGrant(ask: GrantAsk, onBehalf: OnBehalf, caller: RpcCaller): Promise<GrantAnswer>;
  /** What the ledger charged over a range, for the owner's `/usage` in chat beside telemetry's usage. */
  spending(range: SpendRange, account?: AccountId): Promise<Spending>;
  /** The client's first passkey on its RP ID: allowed only with a one-use code the owner made on the admin page. */
  clientEnrollOptions(site: ClientSite, code: string): Promise<ClientCeremony | ClientRefusal>;
  clientEnroll(site: ClientSite, challengeId: string, response: unknown, device: string): Promise<ClientSignedIn | ClientRefusal>;
  /** Sign-in: one user-verified assertion from a passkey registered on the client's RP ID. */
  clientSignInOptions(site: ClientSite): Promise<ClientCeremony | ClientRefusal>;
  clientSignIn(site: ClientSite, challengeId: string, response: unknown, device: string): Promise<ClientSignedIn | ClientRefusal>;
  /** The device a session token signs in, or null when it ended, was revoked, or never was. */
  clientSession(token: string): Promise<ClientDevice | null>;
  clientSignOut(token: string): Promise<void>;
  /** The owner's decision on a waiting ticket (`approve`/`deny`) or grant (`allow`/`decline`) from a card, by the device
   * whose live session `token` is; its `decided` notice closes the card everywhere. */
  decide(token: string, id: string, decision: string): Promise<{ status: string } | ClientRefusal>;
  /** The owner's library at its branch's head, and one file's text, for a device whose live session `token` is. */
  libraryTree(token: string): Promise<LibraryTree | LibraryRefusal>;
  libraryFile(token: string, path: string, sha: string): Promise<LibraryFile | LibraryRefusal>;
  /** A save takes a user-verified passkey assertion whose challenge is bound to the change's digest, then commits it. */
  librarySaveOptions(site: ClientSite, token: string, change: unknown): Promise<ClientCeremony | LibraryRefusal>;
  librarySave(site: ClientSite, token: string, challengeId: string, response: unknown, change: unknown): Promise<LibrarySaved | LibraryRefusal>;
  /** The owner's message `text` to the bot on Sprite `machine`: when it is `/land-setup <owner>/<name>`, that bot may set
   * the repository up for the next hour (`setup.ts`), and the repository is answered; otherwise null. Only the Desk calls
   * this, because only it sees what the owner typed. */
  permitSetup(machine: string, text: string): Promise<{ repo: string } | null>;
  /** Forks the template into the Sprite `bot-<id>`, with its own bot token, and starts its box, whose hello tells chat
   * the bot is ready. Safe to call again after a failure. */
  /** A Desk's wake of one of its bots' machines, through the one pool that decides every slot. */
  wakeMachine(account: AccountId, bot: BotId, machine: MachineRef, why: WakeReason, warm: string | null): Promise<WakeAnswer>;
  /** The work a queued wake was for was dropped: the bot leaves the line. */
  cancelWake(account: AccountId, bot: BotId, machine: MachineRef): Promise<void>;
  /** A Desk's facts about one bot; the pool answers whether it now holds the machine's keep-awake lease. */
  reportMachine(account: AccountId, bot: BotId, machine: MachineRef, report: LivenessReport): Promise<Hold>;
  /** A Desk heard from a machine that it had let sleep, as a visitor of a page starts it with no wake of the pool's. */
  machineAwake(account: AccountId, bot: BotId, machine: MachineRef): Promise<void>;
  /** Before a program of a bot runs in the cloud, in the isolate that `program` names: counts it, or says why the
   * account has no time left for it. */
  countProgram(account: AccountId, bot: BotId, program: string): Promise<ProgramPermit>;
  /** The same for a caller of Tools. Only a bot's programs count. */
  countToolProgram(onBehalf: OnBehalf, program: string): Promise<ProgramPermit>;
  /** Where a new bot's machine goes, on `provider` (Fly Sprites when absent), answered before its box starts so the
   * Desk records its name first. It takes no running slot. Refused with `out_of_stock` when no cell of the provider
   * takes new bots. */
  placeMachine(account: AccountId, bot: BotId, preferred: string, provider: ProviderId, session: string): Promise<Placed>;
  /** The providers a new bot of the account can go to, and which are out of stock. */
  machineOptions(account: AccountId): Promise<MachineOption[]>;
  meteredBotIds(account: AccountId): Promise<string[]>;
  /** Whether the account's owner can send bots files over 25 MB. */
  largeFiles(account: AccountId): Promise<boolean>;
  /** The placed machine's first start: its slot, its bot token, and its box. */
  makeMachine(account: AccountId, bot: BotId, machine: MachineRef, spec: MachineSpec, session: string | null): Promise<MadeMachine>;
  deleteBot(sprite: string, account: AccountId, bot: BotId, session: string): Promise<BotAnswer>;
  /** The account's model sign-ins and which login each bot runs each provider on, for a device whose live session
   * `token` is. No secret is ever in an answer. */
  modelSettings(token: string): Promise<ModelSettings | ClientRefusal>;
  /** A pasted API key or `claude setup-token` token, sealed in the account's Vault. */
  addModelKey(token: string, provider: ModelProvider, value: string): Promise<ModelLoginView | ClientRefusal>;
  /** ChatGPT's device-code sign-in, run by the gateway: `start`, then `finish` with the poll handle until it answers. */
  addModelSignIn(token: string, provider: ModelProvider, step: SignInStep): Promise<SignInAnswer>;
  /** Which login a bot, or with `bot` null every bot without its own pick, runs a provider on, from its next request. */
  useModelLogin(token: string, bot: string | null, provider: ModelProvider, login: string | null): Promise<{ ok: true } | ClientRefusal>;
  removeModelLogin(token: string, id: string): Promise<{ ok: true } | ClientRefusal>;
  /** `machineOptions` for a device whose live session `token` is, for the Create form. */
  clientMachineOptions(token: string): Promise<MachineOption[] | ClientRefusal>;
  /** The account's plan, compute hours and space, for its Billing page. `filesBytes`: what the files in its chats take. */
  plan(token: string, botCreatedAt?: Record<string, number>, filesBytes?: number): Promise<PlanView | ClientRefusal>;
  /** Polar's checkout for Plus, coming back to `returnUrl`, or its portal, where the account manages what it bought. */
  billingLink(token: string, returnUrl: string, what?: PolarPage): Promise<{ url: string } | ClientRefusal>;
  /** Lets hours past the plan's cost up to `usd` a month, in whole US dollars; 0 has bots stop at the plan's. */
  setExtraHours(token: string, usd: number): Promise<{ ok: true } | ClientRefusal>;
  /** What the owner of Bucky has to tell the account on this surface, until it is put away on any device. */
  announcement(token: string, on: Surface): Promise<{ announcement: AnnouncementView | null } | ClientRefusal>;
  /** All of them on this surface, newest first. */
  announcements(token: string, on: Surface): Promise<{ announcements: AnnouncementView[] } | ClientRefusal>;
  putAnnouncementAway(token: string, id: number): Promise<{ ok: true } | ClientRefusal>;
}
