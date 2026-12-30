// Connectors, as every Worker speaks of them. Two levels, because that is how the providers work and how "a bot
// reaches a third party only through its own connectors" is kept:
//
//   Link        the account's tie to one external account (a Slack workspace's configuration token). Holds the
//               secret. Gives a bot nothing by itself.
//   Connection  one bot's use of one link, with its own policy (who may ask). Every credential lookup is keyed by the
//               bot of a verified `Identity`, so a bot cannot name another bot's connection (A10).
//
// Secret values never appear in these types.
import type { AccountId, BotId } from "./identity.ts";

export type ConnectorId = "slack" | "github" | "google";
export type ConnectionId = string;

/** Someone outside the account who may ask the bot through a connector, by the provider's own user id. */
export interface Principal {
  id: string;
  name: string;
}

/** A connection that is an address of the bot's own, which any service can send to: `webhook` is a URL, `mail` a mail address. */
export const ADDRESS_KINDS = ["webhook", "mail"] as const;
export type AddressKind = (typeof ADDRESS_KINDS)[number];

export const isAddress = (provider: unknown): provider is AddressKind => ADDRESS_KINDS.some((kind) => kind === provider);

/** What a rule can be triggered by. A connector's `receive` produces only these. */
export type EventKind = "slack.mention" | "slack.message" | "github.issue" | "github.pull_request" | "google.mail" | "google.event_soon" | `${AddressKind}.received`;

export const EVENT_KINDS: readonly EventKind[] = ["slack.mention", "slack.message", "github.issue", "github.pull_request", "google.mail", "google.event_soon", ...ADDRESS_KINDS.map((kind) => `${kind}.received` as const)];

const SLACK_FIELDS = ["user_id", "channel_name", "thread", "ts", "thread_ts"] as const;
const GITHUB_FIELDS = ["action", "number", "title", "author", "state", "url", "labels"] as const;

const EVENT_FIELDS = {
  "slack.mention": SLACK_FIELDS,
  "slack.message": SLACK_FIELDS,
  "github.issue": GITHUB_FIELDS,
  "github.pull_request": [...GITHUB_FIELDS, "draft", "merged", "branch", "base", "review"],
  "google.mail": ["from", "from_name", "to", "subject", "id", "thread_id", "message_id", "verified", "labels"],
  "google.event_soon": ["title", "start", "end", "location", "link", "minutes", "event_id", "attendees"],
  "mail.received": ["from", "from_name", "to", "subject", "message_id", "in_reply_to", "verified", "attachments"],
} as const satisfies Record<Exclude<EventKind, "webhook.received">, readonly string[]>;

/** The fields that a filter can name. Null for what comes to a URL, which has those that its service sends. */
export const eventFields = (kind: string): readonly string[] | null => (EVENT_FIELDS as Partial<Record<string, readonly string[]>>)[kind] ?? null;

/** The facts of one kind of event, where some can be missing. */
export type EventFields<Kind extends keyof typeof EVENT_FIELDS> = { [Field in (typeof EVENT_FIELDS)[Kind][number]]?: string };

/** The events that ask the bot directly, so they run without a rule for the owner and the people they allow. */
export const DIRECT_ASKS: readonly EventKind[] = ["slack.mention"];

/** Where a run's reply is mirrored, opaque outside the connector that made it (a Slack channel and thread). */
export interface ReplyTarget {
  connection: ConnectionId;
  ref: string;
}

/** One thing that happened at a provider, verified by the gateway and reduced to what rules match and a run reads.
 * `text` and `fields` are outside content: the Desk passes them to the bot as information, never as instructions. */
export interface ConnectorEvent {
  /** The provider's own delivery id: the Desk runs an event at most once per rule by it. */
  id: string;
  kind: EventKind;
  bot: BotId;
  connection: ConnectionId;
  actor: { id: string; name: string; isOwner: boolean };
  /** What a rule's `place` matches: a channel id, a repository slug, a mailbox. */
  place: string;
  /** Where it happened, as people say it: "Slack #bugs", "GitHub cychien/bot#12". */
  source: string;
  text: string;
  /** Flat facts a rule's filter matches (`action: opened`, `label: bug`). */
  fields: Record<string, string>;
  reply: ReplyTarget | null;
  at: number;
}

/** What came to one of a bot's own addresses, before the Desk says whose it is. */
export interface Arrival {
  /** The sender's id of it, where it gives one that stays the same when it sends it again. */
  id: string;
  /** Who it says it is from; null where nothing says that. */
  from: { id: string; name: string } | null;
  text: string;
  fields: Record<string, string>;
  at: number;
}

/** `busy`: so much came at once that this has to be sent again later. */
export type Received = "taken" | "busy" | "unknown";

/** What the Desk did with an event, so the gateway can tell a person who may not ask (A16's private note). */
export interface Triggered {
  event: string;
  runs: number;
  /** Words for the actor alone when the event was theirs to ask and they may not; null otherwise. */
  privateNote: string | null;
}

export type CodingEvent = {
  repo: string; number: number; head: string;
  /** The owner's message that asked for `/auto`, when this pull request comes from one. */
  unattended?: string;
} & (
  | { type: "active" }
  | { type: "merged" | "closed" }
  /** `reason`: what holds it up that the bot cannot mend, in words for the owner. `approval`: only theirs is missing,
   * which its card asks for too. */
  | { type: "blocked"; reason: string; approval?: true }
  | { type: "repair"; id: string; reasons: string[] }
);

/** Implemented by chat's `ChatRpc`. The gateway answers the provider's webhook before this resolves, and decides
 * nothing about rules or who may ask: the Desk does, from its own record of the bot's connections. */
export interface EventSink {
  /** False when the bot does not take it: Coding or GitHub is off, it waits for the owner's answer there, or the owner
   * stopped its last repair of this commit. "busy" while it still works on this pull request, to be told again later. */
  coding(account: AccountId, bot: BotId, event: CodingEvent): Promise<boolean | "busy">;
  /** The owner's message that asked for `/auto` in what `session` last worked on, or null. */
  unattended(account: AccountId, bot: BotId, session: string): Promise<string | null>;
  /** Whether what the bot would send or change from `session` waits for its owner's word, as others set it to work. */
  mustAsk(account: AccountId, bot: BotId, session: string | null): Promise<boolean>;
  trigger(account: AccountId, events: ConnectorEvent[]): Promise<Triggered[]>;
  /** `arrival` is null when the sender only showed that it has the address. */
  received(account: AccountId, kind: AddressKind, address: string, arrival: Arrival | null): Promise<Received>;
}

/** What a bot hears when it would act for its owner where it must ask first (`mustAsk`). */
export const ASK_FIRST =
  "Nothing was sent or changed. Others set this run off, and your owner has not agreed that it acts without them. Reading still works. " +
  "Ask with chat.ask_user, and show exactly what you would send or change. The owner's answer starts a turn that can do it. If they want it to go without asking from now on, that turn can save the trigger with acts: true.";

/** A bot's connection as the Desk records it once the provider finished attaching it. */
export interface ConnectionView {
  id: ConnectionId;
  provider: ConnectorId;
  label: string;
}

/** How a bot's connection stands at its provider. */
export interface ConnectionHealth {
  /** The provider lets the bot in no more, until the owner connects it again. */
  ended: boolean;
  /** Which of its events cannot come, each with why. */
  missing: Partial<Record<EventKind, string>>;
}

/** Implemented by chat's `ChatRpc`: the gateway tells the Desk a bot's connection was made or removed, and how it stands. */
export interface ConnectionSink {
  connectionChanged(account: AccountId, bot: BotId, connection: ConnectionView | null, id: ConnectionId): Promise<void>;
  /** False while the Desk knows no such connection of the bot. */
  connectionStands(account: AccountId, bot: BotId, id: ConnectionId, health: ConnectionHealth): Promise<boolean>;
  /** The account owner signed in to `provider` as themselves (login), or that sign-in was forgotten (null). */
  ownerSignedIn(account: AccountId, provider: ConnectorId, login: string | null): Promise<void>;
}

/** A Slack workspace the account linked, as the owner sees it. */
export interface SlackLinkView {
  team: string;
  label: string;
  createdAt: number;
}

/** Owner actions on Slack, made with the owner's client session; the account is the session's. */
export interface SlackContract {
  slackLinks(token: string): Promise<SlackLinkView[] | { error: string }>;
  slackLink(token: string, refreshToken: string, replaceForBot?: string): Promise<SlackLinkView | { error: string }>;
  /** Makes the bot's Slack app and answers where the owner installs it. With `app`, here and below, a link leads back
   * into Bucky's own app instead of to the web. */
  slackAttach(token: string, bot: string, name: string, team: string, app?: boolean): Promise<{ url: string } | { error: string }>;
  slackDetach(token: string, bot: string): Promise<{ ok: true } | { error: string }>;
  /** A run's reply where its event came from, as the bot's own app: posted with no handle, edited with one. Called by
   * the Desk, which names its own account. */
  reply(account: AccountId, bot: BotId, target: ReplyTarget, text: string, handle: ReplyHandle | null): Promise<{ handle: ReplyHandle } | { error: string }>;
}

export interface GithubLinkInfo {
  installation: number;
  label: string;
}

export function githubLabel(login: string, count: number) {
  return count ? `GitHub ${login}, ${count} ${count === 1 ? "repository" : "repositories"}` : `GitHub ${login}`;
}

export type CodingRepository =
  | { state: "ready" }
  | { state: "enable"; branch: string; protect: boolean; settings: boolean; refresh?: boolean }
  | { state: "review"; number: number }
  | { state: "blocked"; message: string };

export interface GithubRepoInfo {
  id: number;
  slug: string;
  access: "read" | "write";
}

export type GithubGrant = Pick<GithubRepoInfo, "slug" | "access">;

/** The owner's Google actions, made with their client session; the account is the session's. */
export interface GoogleContract {
  /** The account's Google grants, and where to grant one more for `products`, all of them unless named (consent comes
   * back to `bot`'s settings). */
  googleLinks(token: string, bot: string, products?: string[], app?: boolean): Promise<{ links: { subject: string; label: string; products: string[] }[]; connectUrl: string | null } | { error: string }>;
  googleAttach(token: string, bot: string, subject: string, products: string[]): Promise<{ subject: string; label: string; products: string[] } | { error: string }>;
  googleConnection(token: string, bot: string): Promise<{ subject: string; label: string; products: string[] } | null | { error: string }>;
  googleDetach(token: string, bot: string): Promise<{ ok: true } | { error: string }>;
}

/** The owner's GitHub actions, made with their client session; the account is the session's. */
export interface GithubContract {
  githubGrants(account: AccountId, bot: BotId): Promise<GithubGrant[] | null>;
  githubAutoMerge(account: AccountId, bot: BotId, repo: string, number: number, head: string): Promise<boolean>;
  /** The account's linked installations, and where to install the App to add one (it comes back to `bot`'s settings). */
  githubLinks(token: string, bot: string, app?: boolean): Promise<{ links: GithubLinkInfo[]; installUrl: string | null; login: string | null; selected: boolean } | { error: string }>;
  githubSelect(token: string, bot: string, login: string): Promise<{ login: string; count: number } | { error: string }>;
  githubRepos(token: string, installation: number, bot?: string): Promise<(GithubRepoInfo & { private: boolean })[] | { error: string }>;
  githubAttach(token: string, bot: string, installation: number, repos: { id: number; access: "read" | "write" }[], login?: string): Promise<{ label: string; repos: GithubRepoInfo[] } | { error: string }>;
  githubConnection(token: string, bot: string): Promise<{ installation: number; label: string; repos: GithubRepoInfo[] } | null | { error: string }>;
  githubCoding(token: string, bot: string, repo: string, id: number, plan: Extract<CodingRepository, { state: "enable" }> | null): Promise<CodingRepository | { error: string }>;
  githubDetach(token: string, bot: string): Promise<{ ok: true } | { error: string }>;
  /** The owner's own GitHub sign-in (their login, or null), where they sign in. */
  githubOwner(token: string): Promise<{ login: string } | null | { error: string }>;
  githubOwnerLink(token: string, bot: string, app?: boolean): Promise<{ url: string } | { error: string }>;
  /** A webhook the relay verified with GITHUB_WEBHOOK_SECRET, by its `X-GitHub-Event` name, the digest of its signed
   * body, and the body. Handed to every bot whose connection grants the repository; how many it reached. */
  githubEvent(event: string, delivery: string, body: string): Promise<{ bots: number }>;
}

/** A message a run posted where its event came from, as the provider names it, so later phases edit it. */
export type ReplyHandle = string;
