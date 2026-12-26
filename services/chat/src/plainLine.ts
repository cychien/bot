const MARKED = /`([^`\n]+)`|!?\[([^\]\n]+)\]\(https?:\/\/[^\s)]+\)|(\*\*|__)(?=\S)(.+?)(?<=\S)\3/g;

/** A line of Markdown as the words it stands for. Code keeps every character. */
export function plainLine(markdown: string): string {
  return markdown.trim()
    .replace(/^(?:#{1,6}|>|[-*+])\s+/, "")
    .replace(MARKED, (_, code?: string, link?: string, _mark?: string, strong?: string) => code ?? plainLine(link ?? strong!))
    .replace(/\s+/g, " ").trim();
}

const SHOWN = 1200;
const RULE = /^(?:---+|\*\*\*+|___+)$/;

function tableCells(line: string): string[] {
  return line.replace(/^\||\|$/g, "").split(/(?<!\\)\|/).map(cell => cell.trim().replaceAll("\\|", "|"));
}

export function plainLines(markdown: string): string[] {
  const lines = markdown.slice(0, SHOWN).split("\n").map(line => line.trim());
  const words: string[] = [];
  let fence = "";
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const mark = line.match(/^`{3,}|^~{3,}/)?.[0];
    if (mark) {
      if (!fence) fence = mark;
      else if (mark.startsWith(fence) && line === mark) fence = "";
      continue;
    }
    if (!line || RULE.test(line)) continue;
    const divider = lines[i + 1];
    if (!fence && line.includes("|") && divider?.includes("|")) {
      const headers = tableCells(line).map(plainLine);
      const alignments = tableCells(divider);
      if (headers.length === alignments.length && alignments.every(cell => /^:?-+:?$/.test(cell))) {
        i++;
        if (!lines[i + 1]?.includes("|")) words.push(headers.join(" · "));
        while (lines[i + 1]?.includes("|")) {
          const row = tableCells(lines[++i]!).map(plainLine);
          words.push(row.map((value, column) => [headers[column], value].filter(Boolean).join(" ")).join(" · "));
        }
        continue;
      }
    }
    const text = plainLine(line.replace(/^[-*+]\s+/, "• "));
    if (text) words.push(text);
  }
  return words;
}
