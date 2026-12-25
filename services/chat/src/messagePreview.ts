import { cardLine } from "./catalog";
import type { MessageView } from "./clientwire";

export type PreviewedMessage = Pick<MessageView, "role" | "text" | "card" | "outcome" | "attachments">;

/** A message in one line, as the lists of bots and sessions show it. */
export function messagePreview(message: PreviewedMessage | undefined): string {
  if (!message) return "";
  if (message.role === "card") return message.card ? `${cardLine(message.card)}${message.card.outcome ? ` · ${message.card.outcome}` : ""}` : "";
  const words = message.text.replace(/\[([^\]\n]+)\]\(https?:\/\/[^\s)]+\)/g, "$1").replace(/[#*_`>]/g, "").replace(/\s+/g, " ").trim();
  const files = message.attachments?.length ?? 0;
  if (!words && message.outcome?.kind === "stopped" && !message.outcome.by) return "Stopped";
  const text = words || (files === 1 ? (message.attachments[0]!.mime.startsWith("image/") ? "Photo" : message.attachments[0]!.name) : files > 1 ? `${files} files` : "");
  return message.role === "owner" ? `You: ${text}` : text;
}
