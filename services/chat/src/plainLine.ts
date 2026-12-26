const MARKED = /`([^`\n]+)`|!?\[([^\]\n]+)\]\(https?:\/\/[^\s)]+\)|(\*\*|__)(?=\S)(.+?)(?<=\S)\3/g;

/** A line of Markdown as the words it stands for. Code keeps every character. */
export function plainLine(markdown: string): string {
  return markdown.trim()
    .replace(/^(?:#{1,6}|>|[-*+])\s+/, "")
    .replace(MARKED, (_, code?: string, link?: string, _mark?: string, strong?: string) => code ?? plainLine(link ?? strong!))
    .replace(/\s+/g, " ").trim();
}

const SHOWN = 1200;
const FENCE_OR_RULE = /^(?:```|~~~|(?:---+|\*\*\*+|___+)$)/;

/** The lines a longer text opens with, as plain words. Lists keep their dots. */
export function plainLines(markdown: string): string[] {
  return markdown.slice(0, SHOWN).split("\n").map((line) => line.trim())
    .filter((line) => !FENCE_OR_RULE.test(line))
    .map((line) => plainLine(line.replace(/^[-*+]\s+/, "• ")))
    .filter(Boolean);
}
