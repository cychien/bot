import type { ElementContent, Root } from "hast";
import type { Nodes } from "mdast";
import { type AnchorHTMLAttributes, type HTMLAttributes, type ImgHTMLAttributes, type TableHTMLAttributes, useContext } from "react";
import Markdown, { defaultUrlTransform, type ExtraProps } from "react-markdown";
import remarkGfm from "remark-gfm";
import { bareLinks } from "./bareLinks";
import { settled } from "./bubbles";
import { OpenPreview } from "./FilePreview";
import { workspaceName } from "./preview";
import { workspaceFileUrl, workspacePath } from "./links";
import { BotFiles } from "./MessageText";
import { wordStarts } from "./textReveal";
import { CopyButton } from "./ui/copy";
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
      if (!open || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
      event.preventDefault();
      open({ name, url }, event.currentTarget);
    }}>{children}</a>
  );
}

/** An image in the workspace is a link: showing it would wake the bot's machine each time the chat is read. */
function Picture({ src = "", alt, node: _, ...props }: ImgHTMLAttributes<HTMLImageElement> & ExtraProps) {
  const path = workspacePath(src);
  return path === null ? <img {...props} src={src} alt={alt} /> : <Link href={src}>{alt || path}</Link>;
}

function CodeBlock({ node, children, ...props }: HTMLAttributes<HTMLPreElement> & ExtraProps) {
  const code = node?.children[0];
  const names = code?.type === "element" ? code.properties.className : undefined;
  const language = Array.isArray(names) ? String(names[0]).replace(/^language-/, "") : "Code";
  const text = code?.type === "element" && code.children[0]?.type === "text" ? code.children[0].value.replace(/\n$/, "") : "";
  return (
    <div className="code-block">
      <header><span>{language}</span><CopyButton value={text} label="Copy code" /></header>
      <pre {...props} tabIndex={0}>{children}</pre>
    </div>
  );
}

function Table({ node: _, ...props }: TableHTMLAttributes<HTMLTableElement> & ExtraProps) {
  return <div className="table-block"><table {...props} /></div>;
}

/** Gives each word from `from` on an element of its own, so it can fade in. */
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

/** `growing` is for words still being written. */
export default function RichText({ children, card = false, growing = false }: { children: string; card?: boolean; growing?: boolean }) {
  return (
    <Markdown
      components={{ input: Checkbox, a: Link, img: Picture, pre: CodeBlock, table: Table }}
      remarkPlugins={[remarkGfm, bareLinks, lineBreaks]}
      urlTransform={(url) => (workspacePath(url) === null ? defaultUrlTransform(url) : url)}
      rehypePlugins={growing ? [[revealWords, Math.max(0, children.length - REVEAL_TAIL)]] : undefined}
      disallowedElements={card ? ["img"] : undefined}
      unwrapDisallowed={card}
    >
      {growing ? settled(children) : children}
    </Markdown>
  );
}
