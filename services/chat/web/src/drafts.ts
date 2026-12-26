import { useSyncExternalStore } from "react";
import { moveMentions } from "./mentions";
import type { BotMention, MessageView } from "../../src/clientwire";
import { type Upload, uploaded } from "./uploads";

/** What the owner is writing in a tab and has not sent. */
export interface Draft {
  text: string;
  uploads: Upload[];
  mentions: BotMention[];
  /** How many times something was put into it for the owner to go on from. */
  placed: number;
}

const BLANK: Draft = { text: "", uploads: [], mentions: [], placed: 0 };

/** By tab, kept while the page is open. */
const drafts = new Map<string, Draft>();
const watchers = new Set<() => void>();

export function draftOf(tab: string): Draft {
  return drafts.get(tab) ?? BLANK;
}

export function editDraft(tab: string, change: Partial<Draft> | ((draft: Draft) => Partial<Draft>)): void {
  const draft = draftOf(tab);
  const patch = typeof change === "function" ? change(draft) : change;
  const next = { ...draft, ...patch };
  if (!patch.mentions && patch.text !== undefined) next.mentions = moveMentions(draft.text, next.text, draft.mentions);
  if (next.text === "" && next.uploads.length === 0) drafts.delete(tab);
  else drafts.set(tab, next);
  for (const watcher of watchers) watcher();
}

export function clearDraft(tab: string): void {
  editDraft(tab, BLANK);
}

/** Puts a message that was not read in front of what is typed, as a terminal does. */
export function putBack({ tab, text, attachments }: Pick<MessageView, "tab" | "text" | "attachments">): void {
  editDraft(tab, (draft) => ({
    text: [text, draft.text].filter(Boolean).join("\n"),
    uploads: [...attachments.map(uploaded), ...draft.uploads],
    placed: draft.placed + 1,
  }));
}

export function suggest(tab: string, words: string): void {
  editDraft(tab, (draft) => ({ text: [draft.text, words].filter(Boolean).join("\n"), placed: draft.placed + 1 }));
}

export function isWritten({ text, uploads }: Draft): boolean {
  return text.trim() !== "" || uploads.length > 0;
}

export function anyWritten(): boolean {
  return [...drafts.values()].some(isWritten);
}

function watch(watcher: () => void): () => void {
  watchers.add(watcher);
  return () => watchers.delete(watcher);
}

export function useDraft(tab: string): Draft {
  return useSyncExternalStore(watch, () => draftOf(tab));
}
