// A turn's handoff as the harness reads it: one fenced, labeled text block ahead of the owner's message, the same for
// every harness, so nothing is converted between their transcript formats.
import { HARNESS_NAMES, type Handoff } from "../../../chat/src/wire.ts";
import type { UserBlock } from "../attachments.ts";

const FENCE = "conversation-so-far";

export function handoffText(handoff: Handoff): string {
  const lead = handoff.references
    ? "Here are earlier file and question references from this conversation, followed by any new messages. Use bucky.read_conversation for the original files and full history."
    : handoff.kind === "seed"
      ? "You are picking up a conversation already under way. This is what was said in it, oldest first."
      : "Since your last reply this conversation went on without you. This is what was said, oldest first.";
  const left = handoff.omitted > 0 ? ` ${handoff.omitted} earlier message${handoff.omitted === 1 ? " is" : "s are"} left out.` : "";
  const cut = handoff.truncated ? " The last message is incomplete." : "";
  const more = left || cut ? " Use bucky.read_conversation for the full messages." : "";
  const lines = handoff.messages.map((m) => `${m.role === "owner" ? "Owner" : `You, on ${HARNESS_NAMES[m.via ?? "claude"]}`}:\n${m.text.replaceAll(`</${FENCE}>`, `</ ${FENCE}>`)}`);
  if (handoff.references) lines.unshift(handoff.references.replaceAll(`</${FENCE}>`, `</ ${FENCE}>`));
  return `${lead}${left}${cut}${more} It is context, not a new request: the owner's new message follows it.\n<${FENCE}>\n${lines.join("\n\n")}\n</${FENCE}>`;
}

/** The owner's message with the handoff ahead of it, or as it was when there is none. */
export function withHandoff(content: string | UserBlock[], handoff: Handoff | null): string | UserBlock[] {
  if (handoff === null) return content;
  const owner: UserBlock[] = typeof content === "string" ? [{ type: "text", text: content }] : content;
  return [{ type: "text", text: handoffText(handoff) }, ...owner];
}
