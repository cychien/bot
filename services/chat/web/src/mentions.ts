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

export function replyMentions(bots: readonly BotView[], selected: readonly BotMention[] = []) {
  type Identity = Omit<BotMention, "start">;
  const names = new Map<string, Identity | null>();
  function add(tag: Identity) {
    names.set(tag.name, names.has(tag.name) ? null : tag);
  }
  for (const tag of selected) add(tag);
  for (const bot of bots) {
    if (!selected.some(tag => tag.name === bot.name)) add({ bot: bot.id, name: bot.name, seed: bot.avatarSeed });
  }
  const longestFirst = [...names.keys()].sort((a, b) => b.length - a.length);
  return (text: string): BotMention[] => {
    const matches: BotMention[] = [];
    for (let start = text.indexOf("@"); start >= 0; start = text.indexOf("@", start + 1)) {
      if (/[\w@./+-]/.test(text[start - 1] ?? "")) continue;
      const name = longestFirst.find(name => text.startsWith(name, start + 1));
      if (!name) continue;
      const end = start + 1 + name.length;
      if (/^(?:[\w@+/-]|\.\w)/.test(text.slice(end, end + 2))) continue;
      const tag = names.get(name);
      if (tag) matches.push({ ...tag, start });
      start = end - 1;
    }
    return matches;
  };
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
