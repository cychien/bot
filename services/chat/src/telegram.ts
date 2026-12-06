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

export const TELEGRAM_API = "https://api.telegram.org";
/** createForumTopic alone has been seen to take 8.5 s. */
export const TELEGRAM_TIMEOUT_MS = 30_000;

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

async function digest(text: string): Promise<ArrayBuffer> {
  return crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
}

/** The webhook's secret header against the secret set with `setWebhook`, compared in constant time. */
export async function verifySecret(request: Request, secret: string): Promise<boolean> {
  const given = request.headers.get("x-telegram-bot-api-secret-token") ?? "";
  const [a, b] = await Promise.all([digest(given), digest(secret)]);
  return crypto.subtle.timingSafeEqual(a, b);
}

/** The owner's text message in their private chat with the bot (topics included) as an `Inbound`, or null for
 * anything else: another sender (dropped without a word, so the bot reveals nothing to strangers), the owner in a group
 * the bot was added to (its answers would be posted there), an edit, a service message (a topic created), a message
 * with no text. */
export function parseUpdate(body: unknown, owner: number): Inbound | null {
  if (typeof body !== "object" || body === null) return null;
  const update = body as Partial<TgUpdate>;
  const m = update.message;
  if (typeof update.update_id !== "number" || !m || typeof m.message_id !== "number" || typeof m.chat?.id !== "number") return null;
  if (m.from?.id !== owner || m.from.is_bot || m.chat.type !== "private" || m.chat.id !== owner) return null;
  const text = typeof m.text === "string" ? m.text : typeof m.caption === "string" ? m.caption : null;
  if (text === null || text.trim() === "") return null;
  return {
    update: update.update_id,
    chat: m.chat.id,
    topic: typeof m.message_thread_id === "number" ? m.message_thread_id : 0,
    message: m.message_id,
    text,
    replyTo: typeof m.reply_to_message?.message_id === "number" ? m.reply_to_message.message_id : null,
    at: typeof m.date === "number" ? m.date * 1000 : 0,
  };
}

/** The webhook's answer: Telegram runs one Bot API method carried in the 200 response body, so the acknowledgement
 * (a 👀 reaction on the owner's message) needs no request of its own. */
export function webhookAnswer(chat: number, message: number, emoji: "👀" | "⏳"): Response {
  return Response.json({ method: "setMessageReaction", chat_id: chat, message_id: message, reaction: [{ type: "emoji", emoji }] });
}

export interface Button {
  text: string;
  url: string;
}

/** A failure is `permanent` when Telegram refused the request itself (400, 403: a deleted message, a closed topic, a
 * blocked bot), so sending it again cannot help; otherwise (429, 5xx, a network error) it can. */
export type Answer<T> = { ok: true; result: T } | { ok: false; retryAfterS: number | null; permanent: boolean; description: string };

/** A message that is already what it should be is done, not failed. */
const NOT_MODIFIED = /message is not modified/i;

function where(chat: number, topic: number): Record<string, number> {
  return topic === 0 ? { chat_id: chat } : { chat_id: chat, message_thread_id: topic };
}

function keyboard(buttons: Button[] | undefined): Record<string, unknown> {
  return buttons === undefined ? {} : { reply_markup: { inline_keyboard: buttons.length ? [buttons.map((b) => ({ text: b.text, url: b.url }))] : [] } };
}

/** The Bot API calls the Desk makes. HTML parse mode throughout; render.ts produces safe HTML. Each answers a value:
 * a 429 carries its `retry_after`, which the Desk turns into an alarm instead of a sleep. */
export class Telegram {
  constructor(
    private readonly token: string,
    private readonly fetcher: typeof fetch = (input, init) => fetch(input, init),
    private readonly api: string = TELEGRAM_API,
    private readonly timeoutMs: number = TELEGRAM_TIMEOUT_MS,
  ) {}

  /** Sends a message (into the topic when `topic` is not 0) and returns its id. */
  async send(chat: number, topic: number, html: string, options: { replyTo?: number; buttons?: Button[]; silent?: boolean } = {}): Promise<Answer<number>> {
    const answer = await this.call<{ message_id: number }>("sendMessage", {
      ...where(chat, topic),
      text: html,
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
      ...(options.replyTo ? { reply_parameters: { message_id: options.replyTo, allow_sending_without_reply: true } } : {}),
      ...(options.silent ? { disable_notification: true } : {}),
      ...keyboard(options.buttons),
    });
    return answer.ok ? { ok: true, result: answer.result.message_id } : answer;
  }

  /** Edits a message's text; `buttons` replaces its keyboard ([] removes it). "Message is not modified" counts as done. */
  async edit(chat: number, message: number, html: string, buttons?: Button[]): Promise<Answer<true>> {
    const answer = await this.call("editMessageText", {
      chat_id: chat,
      message_id: message,
      text: html,
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
      ...keyboard(buttons),
    });
    if (answer.ok || NOT_MODIFIED.test(answer.description)) return { ok: true, result: true };
    return answer;
  }

  async react(chat: number, message: number, emoji: string): Promise<Answer<true>> {
    const answer = await this.call("setMessageReaction", { chat_id: chat, message_id: message, reaction: [{ type: "emoji", emoji }] });
    return answer.ok ? { ok: true, result: true } : answer;
  }

  /** A topic in the owner's private chat (createForumTopic), for a project. It takes seconds, so it is never on a
   * message's path. Returns its message_thread_id. */
  async createTopic(chat: number, name: string): Promise<Answer<number>> {
    const answer = await this.call<{ message_thread_id: number }>("createForumTopic", { chat_id: chat, name: name.slice(0, 128) });
    return answer.ok ? { ok: true, result: answer.result.message_thread_id } : answer;
  }

  /** Streams `text` as the draft of the reply in progress (sendMessageDraft); `draft` names it across updates. */
  async draft(chat: number, topic: number, draft: number, text: string): Promise<Answer<true>> {
    const answer = await this.call("sendMessageDraft", { ...where(chat, topic), draft_id: draft, text });
    return answer.ok ? { ok: true, result: true } : answer;
  }

  /** "typing..." for up to 5 s, while a Sprite wakes. */
  async typing(chat: number, topic: number): Promise<Answer<true>> {
    const answer = await this.call("sendChatAction", { ...where(chat, topic), action: "typing" });
    return answer.ok ? { ok: true, result: true } : answer;
  }

  /** One API call. A network failure or a timeout is an answer too, so a caller's retry rule covers it. */
  private async call<T = unknown>(method: string, params: Record<string, unknown>): Promise<Answer<T>> {
    let response: Response;
    try {
      response = await this.fetcher(`${this.api}/bot${this.token}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(params),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      return { ok: false, retryAfterS: null, permanent: false, description: `${method}: ${(error as Error).message}` };
    }
    const body = (await response.json().catch(() => null)) as { ok?: boolean; result?: T; description?: string; parameters?: { retry_after?: number } } | null;
    if (body?.ok === true) return { ok: true, result: body.result as T };
    return {
      ok: false,
      retryAfterS: body?.parameters?.retry_after ?? null,
      permanent: response.status === 400 || response.status === 403,
      description: `${method}: ${body?.description ?? `HTTP ${response.status}`}`,
    };
  }
}
