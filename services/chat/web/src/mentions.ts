import { type BotMention, type BotView, MENTION_LIMIT } from "../../src/clientwire";

export function moveMentions(before: string, after: string, mentions: BotMention[]): BotMention[] {
  if (before === after || !mentions.length) return mentions;
  let left = 0;
  while (left < before.length && before[left] === after[left]) left++;
  const delta = after.length - before.length;
  let right = before.length;
  while (right > left && right + delta > left && before[right - 1] === after[right + delta - 1]) right--;
  return mentions.flatMap(m => {
    if (m.start + 1 + m.name.length <= left) return [m];
    if (m.start >= right) return [{ ...m, start: m.start + delta }];
    return [];
  }).filter(m => validMention(after, m));
}

function validMention(text: string, { start, name }: BotMention): boolean {
  return text.startsWith("@" + name, start) && !/[\w@./+-]/.test(text[start - 1] ?? "") &&
    !/[\w@+-]/.test(text[start + name.length + 1] ?? "") && !insideCode(text.slice(0, start));
}

function insideCode(text: string): boolean {
  let fence = "";
  for (const [mark] of text.matchAll(/`+|~{3,}/g)) {
    if (!fence || fence === mark) fence = fence ? "" : mark;
  }
  return !!fence;
}

export function botSuggestions(bots: BotView[], text: string, caret: number, mentions: BotMention[]) {
  if (caret < 1 || mentions.length >= MENTION_LIMIT || !bots.length) return null;
  const start = text.lastIndexOf("@", caret - 1);
  if (start < 0 || /[\w@./+-]/.test(text[start - 1] ?? "") || insideCode(text.slice(0, start))) return null;
  const name = text.slice(start + 1, caret);
  if (/\s/.test(name) || mentions.some(m => m.start <= start && start <= m.start + m.name.length)) return null;
  const query = name.toLowerCase();
  const options = bots.filter(b => !mentions.some(m => m.bot === b.id)).map(bot => ({
    name: bot.name, bot, description: bot.specialty || bot.job?.trim().split("\n", 1)[0] || "",
  })).filter(o => [o.name, o.bot.id, o.description].some(v => v.toLowerCase().includes(query)))
    .sort((a, b) => Number(b.name.toLowerCase().startsWith(query)) - Number(a.name.toLowerCase().startsWith(query)));
  return options.length ? { options, preferred: 0, token: { start, end: caret, name } } : null;
}
