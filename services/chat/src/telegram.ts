// Telegram at the boundary: the webhook's wire types, parsed into an `Inbound` (or dropped), and the few Bot API
// methods the Desk calls. Nothing past this file sees a Telegram type.
//
// Why Telegram: webhooks are plain HTTPS POSTs with a secret header (no held connection, so no idle cost and no
// gateway connection to keep, unlike Discord's gateway or Slack's Socket Mode), the webhook's own answer can carry one
// API call (the 1 s acknowledgement costs no extra request), messages can be edited (live status), inline URL buttons
// carry passkey links, topics in the private chat (Bot API 9.4) give parallel conversations, sendMessageDraft (9.3,
// open to all bots since 9.5) streams a reply as it is written, and the Bot API is free. Telegram asks for at most about
// one message a second per chat; the Desk's budget keeps to it.
import type { Inbound } from "./model";

/** The subset of Telegram's Update the bot reads. */
export interface TgUpdate {
  update_id: number;
  message?: TgMessage;
}

export interface TgMessage {
  message_id: number;
  message_thread_id?: number;
  date: number;
  chat: { id: number; type: string };
  from?: { id: number; is_bot: boolean };
  text?: string;
  caption?: string;
  reply_to_message?: { message_id: number };
}

/** The webhook's secret header against the secret set with `setWebhook`, compared in constant time. */
export async function verifySecret(request: Request, secret: string): Promise<boolean> {
  // const given = request.headers.get("x-telegram-bot-api-secret-token") ?? ""
  // compare sha256(given) and sha256(secret) with crypto.subtle.timingSafeEqual
  throw new Error("not implemented");
}

/** The owner's text message as an `Inbound`, or null for anything else: another sender (dropped without a word, so the
 * bot reveals nothing to strangers), an edit, a service message, a message with no text. */
export function parseUpdate(body: unknown, owner: number): Inbound | null {
  throw new Error("not implemented");
}

/** The webhook's answer: Telegram runs one Bot API method carried in the 200 response body, so the acknowledgement
 * (a 👀 reaction on the owner's message) needs no request of its own. */
export function webhookAnswer(chat: number, message: number, emoji: "👀" | "📴" | "⏳"): Response {
  // json({ method: "setMessageReaction", chat_id: chat, message_id: message, reaction: [{ type: "emoji", emoji }] })
  throw new Error("not implemented");
}

export interface Button {
  text: string;
  url: string;
}

/** The Bot API calls the Desk makes. HTML parse mode throughout; render.ts produces safe HTML. */
export class Telegram {
  constructor(
    private readonly token: string,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  /** Sends a message (into the topic when `topic` is not 0) and returns its id. */
  async send(chat: number, topic: number, html: string, options: { replyTo?: number; buttons?: Button[]; silent?: boolean } = {}): Promise<number> {
    throw new Error("not implemented");
  }

  /** Edits a message's text; "message is not modified" counts as done. */
  async edit(chat: number, message: number, html: string, buttons?: Button[]): Promise<void> {
    throw new Error("not implemented");
  }

  /** A topic in the owner's private chat (createForumTopic), for a project or a schedule. It takes seconds, so it is
   * never on a message's path. Returns its message_thread_id. */
  async createTopic(chat: number, name: string): Promise<number> {
    throw new Error("not implemented");
  }

  /** Streams `text` as the draft of the reply in progress (sendMessageDraft); `draft` names it across updates. */
  async draft(chat: number, topic: number, draft: number, text: string): Promise<void> {
    throw new Error("not implemented");
  }

  /** "typing..." for up to 5 s, while a Sprite wakes. */
  async typing(chat: number, topic: number): Promise<void> {
    throw new Error("not implemented");
  }

  /** One API call; a 429 answers with its `retry_after`, which the Desk turns into an alarm instead of a sleep. */
  private async call(method: string, params: Record<string, unknown>): Promise<{ ok: true; result: unknown } | { ok: false; retryAfterS: number | null; description: string }> {
    throw new Error("not implemented");
  }
}
