import type { ElementContent, Root } from "hast";
import type { Nodes } from "mdast";
import { type AnchorHTMLAttributes, type ImgHTMLAttributes, useContext } from "react";
import Markdown, { defaultUrlTransform, type ExtraProps } from "react-markdown";
import remarkGfm from "remark-gfm";
import { bareLinks } from "./bareLinks";
import { OpenPreview } from "./FilePreview";
import { previewKind, workspaceName } from "./preview";
import { workspaceFileUrl, workspacePath } from "./links";
import { BotFiles } from "./MessageText";
import { wordStarts } from "./textReveal";
import { Checkbox } from "./ui/field";

const REVEAL_TAIL = 320;

/** Markdown has no line break inside a table cell, so agents write <br> there. Every other tag stays text. */
function lineBreaks() {
  return function walk(node: Nodes) {
    if (!("children" in node)) return;
    node.children = node.children.map((child) => (child.type === "html" && /^<br\s*\/?>$/i.test(child.value.trim()) ? { type: "break" } : child)) as typeof node.children;
    node.children.forEach(walk);
  };
}

function Link({ href = "", children, node: _, ...props }: AnchorHTMLAttributes<HTMLAnchorElement> & ExtraProps) {
  const bot = useContext(BotFiles);
  const open = useContext(OpenPreview);
  const path = workspacePath(href);
  if (path !== null && bot === null) return <>{children}</>;
  if (href.startsWith("#") || href.startsWith(`${location.origin}/`)) return <a {...props} href={href}>{children}</a>;
  if (path === null || bot === null) return <a {...props} href={href} target="_blank" rel="noreferrer">{children}</a>;
  const url = workspaceFileUrl(bot, path);
  const name = workspaceName(path);
  return (
    <a {...props} href={url} title={path} target="_blank" rel="noreferrer" onClick={event => {
      if (!open || !previewKind({ name }) || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
      event.preventDefault();
      open({ files: [{ name, url }], index: 0 });
    }}>{children}</a>
  );
}

/** An image in the workspace is a link: showing it would wake the bot's machine each time the chat is read. */
function Picture({ src = "", alt, node: _, ...props }: ImgHTMLAttributes<HTMLImageElement> & ExtraProps) {
  const path = workspacePath(src);
  return path === null ? <img {...props} src={src} alt={alt} /> : <Link href={src}>{alt || path}</Link>;
}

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
      components={{ input: Checkbox, a: Link, img: Picture }}
      remarkPlugins={[remarkGfm, bareLinks, lineBreaks]}
      urlTransform={(url) => (workspacePath(url) === null ? defaultUrlTransform(url) : url)}
      rehypePlugins={animate ? [[revealWords, Math.max(0, children.length - REVEAL_TAIL)]] : undefined}
      disallowedElements={card ? ["img"] : undefined}
      unwrapDisallowed={card}
    >
      {children}
    </Markdown>
  );
}
