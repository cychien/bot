const LONG_PARAGRAPH_BYTES = 600;

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const HEADING = /^ {0,3}(?:#{1,6}\s|\*\*[^*\n]+\*\*[:：]?$)/;
const RULE = /^ {0,3}(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/;
/** A list, a quote, a table, HTML, code, or what goes on with the block before it. */
const ATTACHED = /^(?: {0,3}(?:[-*+]\s|\d{1,9}[.)]\s|>|\||<)| {2,}|\t)/;
const INTRODUCES = /[:：]$/;
/** How a letter begins: its subject, or a greeting that ends in a comma. */
const LETTER = /^(?:\*{0,2}(?:主旨|主題|標題|件名|subject|title)\*{0,2}[:：]|[^\n]{1,40}[,，]$)/i;
const MOST = 4;

function blocksOf(text: string): string[] {
  const blocks: string[] = [];
  let lines: string[] = [];
  let fence: string | null = null;
  const close = () => {
    if (lines.length) blocks.push(lines.join("\n"));
    lines = [];
  };
  for (const line of text.split("\n")) {
    const mark = FENCE.exec(line)?.[1];
    if (fence === null && !line.trim()) {
      close();
      continue;
    }
    lines.push(line);
    if (fence === null) fence = mark ?? null;
    else if (mark?.startsWith(fence) && line.trim() === mark) fence = null;
  }
  close();
  return blocks;
}

/** The messages a person would send for `text`: one for each short paragraph, with its list or code. What has headings,
 * a long paragraph, a letter, or a draft introduced with a colon stays whole from there on, to read and copy in one
 * piece. More text never changes the messages before the last. */
export function messagesIn(text: string): string[] {
  const messages: string[] = [];
  let whole = false;
  let before = "";
  for (const block of blocksOf(text)) {
    const heading = HEADING.test(block);
    const attached = !heading && (ATTACHED.test(block) || FENCE.test(block) || RULE.test(block));
    const introduced = INTRODUCES.test(before);
    if (!messages.length || (!whole && !attached && !introduced && messages.length < MOST)) messages.push(block);
    else messages[messages.length - 1] += `\n\n${block}`;
    whole ||= heading || RULE.test(block) || LETTER.test(block.trim()) || (!attached && (introduced || new TextEncoder().encode(block.trim()).length > LONG_PARAGRAPH_BYTES));
    before = attached ? "" : block.trimEnd();
  }
  return messages;
}

/** The start of a line that may yet belong to the message before it, as a list, a rule or code. */
const UNDECIDED = /(^|\n)[ \t]*(?:\+|#{1,6}|[-*_`~]{1,3}|\d{1,9}[.)]?)$/;

/** The messages in words still being written. Only the last one grows. */
export const messagesSoFar = (draft: string): string[] => messagesIn(draft.replace(UNDECIDED, "$1"));

const OPEN_LINK = /\[([^\]\n]*)(?:\](?:\([^)\n]*)?)?$/;
const FENCES = /^ {0,3}(?:`{3,}|~{3,})/gm;

/** Words still being written, with the code, bold or link they have only begun drawn as if it were finished. */
export function settled(text: string): string {
  if ((text.match(FENCES)?.length ?? 0) % 2) return text;
  const start = text.lastIndexOf("\n") + 1;
  let line = text.slice(start);
  if (line.split("`").length % 2 === 0) line = line.endsWith("`") ? line.slice(0, -1) : `${line}\``;
  else {
    line = line.replace(OPEN_LINK, "$1");
    if (line.split("**").length % 2 === 0) line = /\*\*$/.test(line) ? line.slice(0, -2) : `${line.replace(/\s*\*?$/, "")}**`;
  }
  return text.slice(0, start) + line;
}
