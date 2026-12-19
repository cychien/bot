import type { ElementContent, Root } from "hast";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { wordStarts } from "./textReveal";
import { Checkbox } from "./ui/field";

const REVEAL_TAIL = 320;

function revealWords(from: number) {
  function split(node: ElementContent): ElementContent[] {
    if ((node.position?.end.offset ?? 0) <= from) return [node];
    if (node.type === "element" && node.tagName !== "code" && node.tagName !== "pre") node.children = node.children.flatMap(split);
    if (node.type !== "text" || node.position?.start.offset === undefined) return [node];
    const offset = node.position.start.offset;
    const starts = wordStarts(node.value, from - offset);
    if (!starts.length) return [node];
    const result: ElementContent[] = [];
    if (starts[0]) result.push({ type: "text", value: node.value.slice(0, starts[0]) });
    starts.forEach((start, i) => {
      result.push({
        type: "element",
        tagName: "span",
        properties: { "data-word": offset + start },
        children: [{ type: "text", value: node.value.slice(start, starts[i + 1]) }],
      });
    });
    return result;
  }
  return (tree: Root) => {
    for (const node of tree.children) if (node.type === "element") split(node);
  };
}

export default function RichText({ children, card = false, animate = false }: { children: string; card?: boolean; animate?: boolean }) {
  return (
    <Markdown
      components={{ input: Checkbox }}
      remarkPlugins={[remarkGfm]}
      rehypePlugins={animate ? [[revealWords, Math.max(0, children.length - REVEAL_TAIL)]] : undefined}
      disallowedElements={card ? ["img"] : undefined}
      unwrapDisallowed={card}
    >
      {children}
    </Markdown>
  );
}
