const normalize = (value: string) => value.normalize("NFKC").toLowerCase().trim();
const common = new Set(["the", "for", "and", "can", "you", "how", "this", "that", "with", "please", "what", "from", "your", "our", "use", "幫我", "請幫", "可以", "一下", "如何", "我的"]);

function terms(text: string) {
  const result = new Set<string>();
  for (const [word] of text.matchAll(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+|[a-z0-9]+|[\p{L}\p{N}]+/gu)) {
    if (/^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(word)) {
      for (let i = 0; i + 1 < word.length; i++) result.add(word.slice(i, i + 2));
    } else if (word.length > 1) result.add(word);
  }
  return result;
}

export function lexical(query: string) {
  const phrase = normalize(query);
  const tokens = [...terms(phrase)].filter(t => !common.has(t)).slice(0, 32);
  return (key: string, title: string, text = "") => {
    const name = normalize(key);
    if (phrase === name || phrase === "$" + name || phrase === "/" + name) return 10;
    const head = normalize(name + " " + title);
    const body = normalize(text);
    if (phrase.length > 1 && head.includes(phrase)) return 3;
    if (phrase.length > 1 && body.includes(phrase)) return 2;
    let score = 0;
    for (const t of tokens) score += head.includes(t) ? 1 : body.includes(t) ? 0.5 : 0;
    return score / Math.max(1, tokens.length);
  };
}
