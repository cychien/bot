import { MESSAGE_LIMIT } from "../../src/clientwire";

const PREVIEW_CHARS = 1000;
const PREVIEW_LINES = 12;

/** The start of a message too long to read past, such as a pasted log; null for one shown whole. */
export function preview(text: string): string | null {
  if (text.length <= PREVIEW_CHARS * 2 && text.split("\n", PREVIEW_LINES * 2 + 1).length <= PREVIEW_LINES * 2) return null;
  const start = text.split("\n", PREVIEW_LINES).join("\n").slice(0, PREVIEW_CHARS).replace(/[\uD800-\uDBFF]$/, "");
  return `${start.trimEnd()}…`;
}

/** Pasted text no message can hold beside what is typed already, as the file to attach in its place. */
export function pastedFile(typed: string, pasted: string): File | null {
  return typed.length + pasted.length > MESSAGE_LIMIT ? new File([pasted], "pasted-text.txt", { type: "text/plain" }) : null;
}
