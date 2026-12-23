import type { Nodes, Root } from "mdast";

/** Chinese and Japanese punctuation, which no web address holds as it is. */
const WIDE = String.raw`\u3000-\u303f\uff01-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65\u201c\u201d\u2026`;
const RUNS_ON = new RegExp(String.raw`(?<![a-z\d/.@-])(?:https?://|www\.)[^\s<>${WIDE}]+(?=[${WIDE}])`, "gi");

/** Ends a bare link at wide punctuation. GFM reads on to the next space, which in Chinese may be sentences away. */
export function bareLinks(this: { parse(text: string): unknown }) {
  return (tree: Root, file: unknown): Root => {
    const source = String(file);
    if (source.search(RUNS_ON) < 0) return tree;
    const kept = written(tree, source);
    const closed = source.replace(RUNS_ON, (text, at: number) => {
      if (kept.some(({ start, end }) => at >= start && at < end)) return text;
      const url = withoutTrail(text);
      return `<${/^www/i.test(url) ? "http://" : ""}${url}>${text.slice(url.length)}`;
    });
    return this.parse(closed) as Root;
  };
}

/** Where an address is code, or part of a link that someone wrote out. */
function written(node: Nodes, source: string): { start: number; end: number }[] {
  const start = node.position?.start.offset ?? 0;
  const bare = node.type === "link" && /[hw]/i.test(source[start]!);
  if ("children" in node && (node.type !== "link" || bare)) return node.children.flatMap((child) => written(child, source));
  return node.type === "text" ? [] : [{ start, end: node.position?.end.offset ?? start }];
}

/** Without the punctuation and the emphasis that close a sentence, as GFM does before a space. */
function withoutTrail(url: string): string {
  const kept = url.replace(/[!"'*,.:;?_~]+$/, "");
  const next = kept.endsWith(")") && kept.split(")").length > kept.split("(").length ? kept.slice(0, -1) : kept;
  return next === url ? url : withoutTrail(next);
}
