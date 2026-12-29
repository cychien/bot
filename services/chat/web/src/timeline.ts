import type { AttachmentRef, ProcessStep } from "../../src/clientwire";
import { passageIn } from "../../src/wire";
import { messagesIn, messagesSoFar } from "./bubbles";

/** What a turn put into the chat, in order. `nth` counts the times the bot spoke; `passing` words came on the way to its
 * reply. An `aside` stays among the steps, unless the owner wrote during the turn, whom it may answer. `growing` ones are
 * still being written. */
export type Item =
  | { kind: "words"; key: string; text: string; nth: number; passing: boolean; growing?: true }
  | { kind: "file"; key: string; file: AttachmentRef }
  | { kind: "message"; key: string; id: number };

interface Said {
  reply?: string;
  draft?: string;
  files?: readonly AttachmentRef[];
}

export function timeline(steps: readonly ProcessStep[], { reply = "", draft = "", files = [] }: Said): Item[] {
  const items: Item[] = [];
  const placed = new Set<string>();
  const lastMessage = reply ? steps.findLastIndex(step => step.kind === "message") : -1;
  let nth = 0;
  let told = 0;
  let asked = false;
  const say = (messages: string[], passing: boolean, part = "") => {
    const last = items.at(-1);
    if (reply && !passing && last?.kind === "words" && last.passing) {
      const first = messages[0];
      if (first === last.text || first?.startsWith(last.text + "\n\n")) items.pop();
    }
    messages.forEach((text, i) => items.push({ kind: "words", key: `${nth}${part}.${i}`, text, nth, passing }));
  };
  for (const [index, step] of steps.entries()) {
    if (step.kind === "file") {
      placed.add(step.file.key);
      items.push({ kind: "file", key: step.file.key, file: step.file });
    } else if (step.kind === "message") {
      items.push({ kind: "message", key: `m${step.id}`, id: step.id });
      asked ||= step.owner === true;
    } else if (step.kind === "text") {
      if (step.aside && !asked) continue;
      if (index < lastMessage || !step.answer || !passageIn(reply, step.text)) say(messagesIn(step.text), !step.answer);
      nth++;
    } else if (step.kind === "said") {
      say(messagesIn(reply.slice(told, step.from)), false, "-");
      say(messagesIn(reply.slice(step.from, step.to)), false);
      told = step.to;
      nth++;
    }
  }
  say(messagesIn(reply.slice(told)), false);
  const drafted = messagesSoFar(draft);
  say(drafted, false);
  if (drafted.length) Object.assign(items.at(-1)!, { growing: true });
  for (const file of files) if (!placed.has(file.key)) items.push({ kind: "file", key: file.key, file });
  return items;
}

const RECENT = 5;

/** How many times the bot spoke before `timeline` shows it: a long turn folds away its earlier passing words. */
export function foldedBefore(items: readonly Item[]): { before: number; messages: number } {
  const words = items.filter((item) => item.kind === "words");
  const before = (words.at(-1)?.nth ?? 0) + 1 - RECENT;
  const messages = words.filter((item) => isFolded(item, before)).length;
  return messages > 1 ? { before, messages } : { before: 0, messages: 0 };
}

export const isFolded = (item: Item, before: number) => item.kind === "words" && item.passing && item.nth < before;
