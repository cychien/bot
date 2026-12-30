const CODE = /`(?<code>[^`\n]+)`/;
const LINK = /!?\[(?<link>[^\]\n]+)\]\((?:<[^>\n]+>|[^\s)]+)(?: "[^"\n]*")?\)/;
const STRONG = /(?<strong>\*\*|__)(?=\S)(?<bold>.+?)(?<=\S)\k<strong>/;
const EMPHASIS = /(?<![\w*])(?<mark>[*_])(?=\S)(?<slanted>(?:(?!\k<mark>).)+)(?<=\S)\k<mark>(?![\w*])/;
const MARKED = new RegExp([CODE, LINK, STRONG, EMPHASIS].map(mark => mark.source).join("|"), "g");

/** A line of Markdown as the words it stands for. Code keeps every character. */
export function plainLine(markdown: string): string {
  return markdown.trim()
    .replace(/^(?:#{1,6}|>|[-*+])\s+/, "")
    .replace(MARKED, (...found) => {
      const { code, link, bold, slanted } = found.at(-1) as Record<string, string | undefined>;
      return code ?? plainLine(link ?? bold ?? slanted!);
    })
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
