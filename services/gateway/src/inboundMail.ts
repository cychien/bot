// Mail to a bot's own address, as Cloudflare Email Routing hands it to this Worker. The bot has no mailbox to open it in
// later, so what it gets here is all it ever sees of the mail.
import PostalMime, { type Email, type Header } from "postal-mime";
import type { Arrival } from "./connector";
import type { Env } from "./env";
import type { AccountId } from "./identity";
import { deliver } from "./inbound";
import { entities, opening, sha256 } from "./util";

/** The account and the address, alone or behind the `+` of one mailbox that takes the mail for all bots. */
const TO = /^(?:[^@+]*\+)?(owner|a[a-z2-7]{15})-([a-z2-7]{24})@/;
/** Mail puts its words before its attachments, so the start of a large one holds them. */
const READ_BYTES = 1_048_576;
const LONGEST_FIELD = 1000;
const LONGEST_TEXT = 100_000;

export async function inboundMail(message: ForwardableEmailMessage, env: Env): Promise<void> {
  const at = Date.now();
  const to = TO.exec(message.to.toLowerCase());
  if (!to) return message.setReject("No such address");
  const mail = await PostalMime.parse((await opening(message.raw, READ_BYTES)).bytes);
  const received = await deliver(env, to[1] as AccountId, "mail", to[2]!, await arrivalOf(mail, message.from, at), at);
  if (received === "unknown") return message.setReject("No such address");
  // Only what a handler throws tells the sending server to try again.
  if (received !== "taken") throw new Error(`The mail was not taken: ${received ?? "no answer"}`);
}

async function arrivalOf(mail: Email, envelope: string, at: number): Promise<Arrival> {
  const from = { id: (mail.from?.address || envelope).toLowerCase(), name: mail.from?.name || mail.from?.address || envelope };
  const told: Record<string, string | undefined> = {
    from: from.id, from_name: mail.from?.name, to: mail.headers.find((h) => h.key === "to")?.value, subject: mail.subject,
    message_id: mail.messageId, in_reply_to: mail.inReplyTo, verified: vouched(mail.headers) ? "yes" : "no",
    attachments: mail.attachments.map((a) => a.filename).filter(Boolean).join(", "),
  };
  return {
    id: mail.messageId ? `m-${(await sha256(mail.messageId)).slice(0, 32)}` : crypto.randomUUID(),
    from, at,
    text: (mail.text?.trim() ? mail.text : await words(mail.html ?? "")).split(/\r?\n/).map((line) => line.trimEnd()).join("\n").replace(/\n{3,}/g, "\n\n").trim().slice(0, LONGEST_TEXT),
    fields: Object.fromEntries(Object.entries(told).flatMap(([name, value]) => (value ? [[name, value.slice(0, LONGEST_FIELD)]] : []))),
  };
}

/** Whether the domain in From says that this mail is its own. Cloudflare puts its finding above all other headers, so
 * one further down came with the mail and proves nothing. */
function vouched(headers: Header[]): boolean {
  const first = headers.find((h) => h.key === "authentication-results")?.value ?? "";
  const [server, ...results] = first.replace(/\([^()]*\)/g, "").toLowerCase().split(";").map((part) => part.trim());
  return server!.split(/\s/)[0] === "mx.cloudflare.net" && results.some((result) => /^dmarc\s*=\s*pass\b/.test(result));
}

/** What HTML mail says, with where its links go. */
async function words(html: string): Promise<string> {
  let said = "";
  let hidden = 0;
  const reader = new HTMLRewriter()
    .on("style, script, title", { element: (e) => { hidden++; e.onEndTag(() => { hidden--; }); } })
    .on("br", { element: () => { said += "\n"; } })
    .on("p, div, tr, li, h1, h2, h3, h4, h5, h6", { element: (e) => { e.onEndTag(() => { said += "\n"; }); } })
    .on("a[href]", {
      element: (e) => {
        const href = e.getAttribute("href")!;
        if (/^https?:/i.test(href)) e.onEndTag(() => { said += ` (${href})`; });
      },
    })
    .onDocument({ text: (t) => { if (!hidden) said += t.text.replace(/\s+/g, " "); } })
    .transform(new Response(html));
  // It fails at a tag too long to be real. What it read until then stands.
  await reader.arrayBuffer().catch(() => null);
  return entities(said).split("\n").map((line) => line.trim()).join("\n");
}
