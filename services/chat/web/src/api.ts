import { startAuthentication, startRegistration } from "@simplewebauthn/browser";
import type { InboxPage, LibraryChange, LibraryFile, LibrarySync, LibraryTree, MessageView, NotificationKind, NotificationSettings, SessionPage, TabView, TranscriptStep } from "../../src/clientwire";
import type { AnnouncementView } from "../../../gateway/src/announcementView";
import type { ComposerOffers } from "../../src/abilities";
import type { ApiProposal } from "../../../gateway/src/connectors/recipes";
import type { ApiAccess, Credential, ProgramKeys } from "../../../gateway/src/connectors/credentials";
import type { Change, Settings } from "../../src/config";
import type { CodingRepository, SlackLinkView } from "../../../gateway/src/connector";
import type { ModelLoginView, ModelProvider, ModelSettings, SignInAnswer, SignInStep } from "../../../gateway/src/modelauth";
import type { PlanView, PolarPage } from "../../../gateway/src/meter";
import type { MachineOption } from "../../../gateway/src/machine";

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await response.json().catch(() => ({}))) as { error?: string };
  if (!response.ok) throw new ApiError(data.error ?? `HTTP ${response.status}`, response.status);
  return data as T;
}

export function inboxPage(actions: boolean, before?: number): Promise<InboxPage> {
  const query = new URLSearchParams();
  if (actions) query.set("filter", "actions");
  if (before) query.set("before", String(before));
  return call("GET", `/v1/client/inbox?${query}`);
}

export function announcement(): Promise<{ announcement: AnnouncementView | null }> {
  return call("GET", "/v1/client/announcement?on=web");
}

export function announcements(): Promise<{ announcements: AnnouncementView[] }> {
  return call("GET", "/v1/client/announcements?on=web");
}

export function putAnnouncementAway(id: number): Promise<void> {
  return call("POST", "/v1/client/announcement/away", { id });
}

export function pushKey(): Promise<{ key: string | null }> {
  return call("GET", "/v1/client/push");
}

export function registerPush(subscription: PushSubscriptionJSON): Promise<void> {
  return call("POST", "/v1/client/push", { subscription });
}

export function notificationSettings(): Promise<NotificationSettings> {
  return call("GET", "/v1/client/notifications");
}

export function changeNotifications(change: Partial<Record<NotificationKind, boolean>>): Promise<NotificationSettings> {
  return call("PUT", "/v1/client/notifications", change);
}

export function chatHistory(bot: string, tab: string, limit: number, before?: number): Promise<{ messages: MessageView[] }> {
  const query = new URLSearchParams({ tab, limit: String(limit) });
  if (before) query.set("before", String(before));
  return call("GET", `/v1/client/bots/${encodeURIComponent(bot)}/messages?${query}`);
}

/** The bot's sessions, the last active first: those the owner has a part in, or its automations' runs. */
export function sessionPage(bot: string, list: "history" | "runs", before: string | null = null, search = ""): Promise<SessionPage> {
  const query = new URLSearchParams({ list });
  if (before) query.set("before", before);
  if (search) query.set("q", search);
  return call("GET", `/v1/client/bots/${encodeURIComponent(bot)}/sessions?${query}`);
}

export function sessionTab(bot: string, tab: string): Promise<{ tab: TabView }> {
  return call("GET", `/v1/client/bots/${encodeURIComponent(bot)}/sessions/${encodeURIComponent(tab)}`);
}

/** Wakes the bot's machine if it sleeps. The ticket opens one look at its screen. */
export function openScreen(bot: string): Promise<{ ticket: string }> {
  return call("POST", `/v1/client/bots/${encodeURIComponent(bot)}/screen`);
}

export function deviceName(): string {
  const ua = navigator.userAgent;
  const kind = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Android/.test(ua) ? "Android" : /Mac/.test(ua) ? "Mac" : /Windows/.test(ua) ? "Windows" : "Device";
  const browser = /Edg\//.test(ua) ? "Edge" : /Chrome\//.test(ua) ? "Chrome" : /Firefox\//.test(ua) ? "Firefox" : /Safari\//.test(ua) ? "Safari" : "";
  return browser ? `${kind} ${browser}` : kind;
}

/** A code that gives the Mac app a session of its own. It opens for the app's secret alone, whose hash is `challenge`. */
export function appCode(challenge: string): Promise<{ code: string }> {
  return call("POST", "/v1/client/app/code", { challenge });
}

export async function appSession(code: string, verifier: string): Promise<void> {
  await call("POST", "/v1/client/app/session", { code, verifier, device: "Mac app" });
}

type Ceremony = { challengeId: string; options: never };

export function signInMethods(): Promise<{ google: boolean; beta: boolean }> {
  return call("GET", "/v1/client/signin/methods");
}

/** Where the browser goes to sign in with Google; the Worker sends it on to Google and back. */
export function googleSignInUrl(invite: string | null, next: string): string {
  const query = new URLSearchParams({ next, device: deviceName(), from: location.origin });
  if (invite) query.set("invite", invite);
  return `/v1/client/signin?${query}`;
}

export async function signIn(): Promise<void> {
  const { challengeId, options } = await call<Ceremony>("POST", "/v1/client/session/options");
  const response = await startAuthentication({ optionsJSON: options });
  await call("POST", "/v1/client/session", { challengeId, response, device: deviceName() });
}

export async function enroll(code: string): Promise<void> {
  const { challengeId, options } = await call<Ceremony>("POST", "/v1/client/enroll/options", { code });
  const response = await startRegistration({ optionsJSON: options });
  await call("POST", "/v1/client/enroll", { challengeId, response, device: deviceName() });
}

/** The owner's tap on a card button the Desk carries out (spec/ability.md, Effects). */
export async function cardAction(id: string, action: string, params: Record<string, unknown>): Promise<void> {
  await call("POST", `/v1/client/cards/${encodeURIComponent(id)}`, { action, params });
}

export function signOut(): Promise<unknown> {
  return call("DELETE", "/v1/client/session");
}

export function libraryTree(): Promise<LibraryTree & { sync: LibrarySync }> {
  return call("GET", "/v1/client/library");
}

export function libraryFile(path: string, sha: string): Promise<LibraryFile> {
  return call("GET", `/v1/client/library/file?path=${encodeURIComponent(path)}&sha=${sha}`);
}

/** A save: the gateway binds a passkey challenge to this exact change, this device's passkey approves it, then it commits. */
export async function saveLibrary(change: LibraryChange): Promise<{ commit: string; sync: LibrarySync }> {
  const { challengeId, options } = await call<Ceremony>("POST", "/v1/client/library/save/options", { change });
  const response = await startAuthentication({ optionsJSON: options });
  return call("POST", "/v1/client/library/save", { challengeId, response, change });
}

export function me(): Promise<{ device: string; library: boolean }> {
  return call("GET", "/v1/client/me");
}

/** A passkey prompt the person cancelled reads better as that than as the browser's own error. */
export function explain(error: unknown): string {
  if (error instanceof Error && error.name === "NotAllowedError") return "The passkey prompt was closed. Try again when you're ready.";
  return error instanceof Error ? error.message : String(error);
}

/** A turn's whole transcript: every step with its tool call's input and output. */
export async function transcriptOf(turn: string): Promise<TranscriptStep[]> {
  return (await call<{ steps: TranscriptStep[] }>("GET", `/v1/client/turns/${encodeURIComponent(turn)}/transcript`)).steps;
}

export function composerOffers(bot: string): Promise<ComposerOffers> {
  return call("GET", `/v1/client/bots/${encodeURIComponent(bot)}/composer`);
}

export function botInfo(scope: string): Promise<Settings> {
  return call("GET", `/v1/client/bots/${encodeURIComponent(scope)}/info`);
}

/** Saves a change, or says why it was refused, for whoever asked for it to show. */
export type Apply = (change: Change) => Promise<string | null>;
export const COULD_NOT_SAVE = "Could not save. Check the connection and try again.";

export function changeInfo(scope: string, base: number, change: Change): Promise<Settings> {
  return call("POST", `/v1/client/bots/${encodeURIComponent(scope)}/info`, { request: crypto.randomUUID(), base, change });
}

async function changeAnyway(bot: string, change: Change): Promise<void> {
  await call("POST", `/v1/client/bots/${encodeURIComponent(bot)}/info`, { request: crypto.randomUUID(), change });
}

/** Takes back one change of a bot's settings; the Desk refuses it once a later change of the same setting exists. */
export const undoChange = (bot: string, id: number): Promise<void> => changeAnyway(bot, { op: "undo", id });

export const removeAutomation = (bot: string, key: string): Promise<void> => changeAnyway(bot, { op: "remove", kind: "automation", key });

export type ConnectorChange =
  | { op: "toggle"; enabled: boolean }
  | { op: "remove" }
  | { op: "connect"; provider?: undefined }
  | { op: "approve" | "decline"; definition: ApiAccess; expansion: ApiProposal; secret?: Credential }
  | { op: "revoke"; definition: ApiAccess; key: string }
  | { op: "connect"; provider: string; operations: string[]; definition?: ApiAccess | ProgramKeys; secret: Credential };

export function editConnector(bot: string, id: string, change: ConnectorChange): Promise<Settings> {
  return call("POST", `/v1/client/bots/${encodeURIComponent(bot)}/connectors/${encodeURIComponent(id)}`, change);
}

export function slackLinks(): Promise<SlackLinkView[]> {
  return call("GET", "/v1/client/slack");
}

export function linkSlack(refreshToken: string): Promise<SlackLinkView> {
  return call("POST", "/v1/client/slack", { refreshToken });
}

export function replaceSlackToken(bot: string, refreshToken: string): Promise<SlackLinkView> {
  return call("PUT", `/v1/client/bots/${encodeURIComponent(bot)}/slack`, { refreshToken });
}

export function attachSlack(bot: string, team: string): Promise<{ url: string }> {
  return call("POST", `/v1/client/bots/${encodeURIComponent(bot)}/slack`, { team });
}

export function detachSlack(bot: string): Promise<Settings> {
  return call("DELETE", `/v1/client/bots/${encodeURIComponent(bot)}/slack`);
}

export function setSlackCanAsk(bot: string, canAsk: { id: string; name: string }[]): Promise<Settings> {
  return call("PUT", `/v1/client/bots/${encodeURIComponent(bot)}/slack/can-ask`, { canAsk });
}

export type GithubRepo = { id: number; slug: string; access: "read" | "write" };
export type GithubRepository = GithubRepo & { private: boolean };
export type GithubSettings = {
  login: string | null;
  selected: boolean;
  links: { installation: number; label: string }[];
  installUrl: string | null;
  connection: { installation: number; label: string; repos: GithubRepo[] } | null;
};

export function githubCoding(bot: string, repo: GithubRepo, plan: Extract<CodingRepository, { state: "enable" }> | null = null): Promise<CodingRepository> {
  return call("POST", `/v1/client/bots/${encodeURIComponent(bot)}/github/coding`, { repo: repo.slug, id: repo.id, plan });
}

export function githubSettings(bot: string): Promise<GithubSettings> {
  return call("GET", `/v1/client/bots/${encodeURIComponent(bot)}/github`);
}

export function githubIdentity(bot: string): Promise<Omit<GithubSettings, "connection">> {
  return call("GET", `/v1/client/bots/${encodeURIComponent(bot)}/github?identity`);
}

export function selectGithub(bot: string, login: string): Promise<Settings> {
  return call("POST", `/v1/client/bots/${encodeURIComponent(bot)}/github`, { login });
}

/** Where the owner signs in to GitHub as themselves, coming back to this bot's settings. */
export function githubOwnerLink(bot: string): Promise<{ url: string }> {
  return call("POST", `/v1/client/bots/${encodeURIComponent(bot)}/github/owner`, {});
}

export function githubRepos(bot: string, installation: number): Promise<GithubRepository[]> {
  return call("GET", `/v1/client/bots/${encodeURIComponent(bot)}/github/${installation}/repos`);
}

export function setGithub(bot: string, login: string, installation: number, repos: { id: number; access: "read" | "write" }[]): Promise<Settings> {
  return call("PUT", `/v1/client/bots/${encodeURIComponent(bot)}/github`, { login, installation, repos });
}

export function removeGithub(bot: string): Promise<Settings> {
  return call("DELETE", `/v1/client/bots/${encodeURIComponent(bot)}/github`);
}

export type GoogleProduct = "gmail" | "calendar" | "drive";
export type GoogleSettings = {
  links: { subject: string; label: string; products: GoogleProduct[]; ended: boolean }[];
  connectUrl: string | null;
  connection: { subject: string; label: string; products: GoogleProduct[] } | null;
};

/** With `products`, its `connectUrl` asks Google for only those. */
export function googleSettings(bot: string, products?: GoogleProduct[]): Promise<GoogleSettings> {
  const query = products ? `?products=${products.join(",")}` : "";
  return call("GET", `/v1/client/bots/${encodeURIComponent(bot)}/google${query}`);
}

export function setGoogle(bot: string, subject: string, products: GoogleProduct[]): Promise<Settings> {
  return call("PUT", `/v1/client/bots/${encodeURIComponent(bot)}/google`, { subject, products });
}

export function removeGoogle(bot: string): Promise<Settings> {
  return call("DELETE", `/v1/client/bots/${encodeURIComponent(bot)}/google`);
}

export function modelSettings(): Promise<ModelSettings> {
  return call("GET", "/v1/client/models");
}

export function addModelKey(provider: ModelProvider, value: string): Promise<ModelLoginView> {
  return call("POST", "/v1/client/models/keys", { provider, value });
}

export function addModelSignIn(provider: ModelProvider, step: SignInStep): Promise<Exclude<SignInAnswer, { error: string }>> {
  return call("POST", "/v1/client/models/signin", { provider, ...step });
}

export function pickModelLogin(bot: string | null, provider: ModelProvider, login: string | null): Promise<{ ok: true }> {
  return call("POST", "/v1/client/models/use", { bot, provider, login });
}

export function removeModelLogin(id: string): Promise<{ ok: true }> {
  return call("DELETE", `/v1/client/models/${encodeURIComponent(id)}`);
}

/** The computers a new bot can live on, each out of stock when it has no room for one more of this account's bots. */
export function machineOptions(): Promise<MachineOption[]> {
  return call("GET", "/v1/client/machines");
}

export function plan(): Promise<PlanView> {
  return call("GET", "/v1/client/plan");
}

/** Where Polar sells `what`, or lets the owner manage what they have. */
export function billingLink(what: PolarPage): Promise<{ url: string }> {
  return call("POST", "/v1/client/plan/billing", { what });
}

/** Lets hours past the plan's cost up to `usd` a month; with 0 bots stop at the plan's. */
export function setExtraHours(usd: number): Promise<{ ok: true }> {
  return call("POST", "/v1/client/plan/extra", { usd });
}
