import type { ElementContent, Root } from "hast";
import type { Nodes, PhrasingContent, Text } from "mdast";
import { type AnchorHTMLAttributes, type HTMLAttributes, type ImgHTMLAttributes, type TableHTMLAttributes, use, useContext } from "react";
import Markdown, { defaultUrlTransform, type ExtraProps } from "react-markdown";
import remarkCjkFriendly from "remark-cjk-friendly";
import remarkGfm, { type Options } from "remark-gfm";
import type { BotMention } from "../../src/clientwire";
import { bareLinks } from "./bareLinks";
import { settled } from "./bubbles";
import { OpenPreview } from "./FilePreview";
import { workspaceName } from "./preview";
import { OpenChat, plainClick, workspaceFileUrl, workspacePath } from "./links";
import { Mention, MentionBots, TurnMentions } from "./Mention";
import { replyMentions } from "./mentions";
import { BotFiles } from "./MessageText";
import { wordStarts } from "./textReveal";
import { CopyButton } from "./ui/copy";
import { Checkbox } from "./ui/field";

declare module "hast" {
  interface ElementData {
    mention?: BotMention;
  }
}

function Span({ node, ...props }: HTMLAttributes<HTMLSpanElement> & ExtraProps) {
  const tag = node?.data?.mention;
  return tag ? <Mention tag={tag} /> : <span {...props} />;
}

const REVEAL_TAIL = 320;

/** One tilde is a range or "about" in a chat, such as 10:00~12:00. Only two strike words out. */
const GFM: [typeof remarkGfm, Options] = [remarkGfm, { singleTilde: false }];

/** Markdown has no line break inside a table cell, so agents write <br> there. Every other tag stays text. */
function lineBreaks() {
  return function walk(node: Nodes) {
    if (!("children" in node)) return;
    node.children = node.children.map((child) => (child.type === "html" && /^<br\s*\/?>$/i.test(child.value.trim()) ? { type: "break" } : child)) as typeof node.children;
    node.children.forEach(walk);
  };
}

/** A bot writes an address, a signature or the facts of an event as lines, which Markdown would join. */
const ownLines = () => replacing(/\n/g, () => ({ type: "break" }));

/** A date, a range, a phone or an invoice number, which a browser would break after a hyphen. */
const HYPHENED = /(?<![\w.:+@/#?=&%–-])(?=[\w.:+]*[–-])(?=[\w.:+–-]*\d)[\w.:+–-]{3,20}(?![\w.:+@/#?=&%–-])/g;
const unbroken = () => replacing(HYPHENED, (text) => ({ type: "emphasis", children: [text], position: text.position, data: { hName: "span", hProperties: { className: ["whitespace-nowrap"] } } }));

function replacing(pattern: RegExp, by: (match: Text) => PhrasingContent) {
  function parts(text: Text): PhrasingContent[] {
    const result: PhrasingContent[] = [];
    let at = 0;
    for (const { index, 0: match } of text.value.matchAll(pattern)) {
      result.push(cut(text, at, index), by(cut(text, index, index + match.length)));
      at = index + match.length;
    }
    return result.concat(cut(text, at)).filter((part) => part.type !== "text" || part.value);
  }
  return function walk(node: Nodes) {
    if (!("children" in node)) return;
    node.children.forEach(walk);
    node.children = node.children.flatMap((child): Nodes[] => (child.type === "text" ? parts(child) : [child])) as typeof node.children;
  };
}

const cut = (text: Text, from: number, to?: number): Text => ({
  ...text,
  value: text.value.slice(from, to),
  position: text.position && { ...text.position, start: { ...text.position.start, offset: (text.position.start.offset ?? 0) + from } },
});

function Link({ href = "", children, node: _, ...props }: AnchorHTMLAttributes<HTMLAnchorElement> & ExtraProps) {
  const bot = useContext(BotFiles);
  const open = useContext(OpenPreview);
  const openChat = useContext(OpenChat);
  const path = workspacePath(href);
  if (path !== null && bot === null) return <>{children}</>;
  if (href.startsWith("#")) return <a {...props} href={href}>{children}</a>;
  if (href.startsWith(`${location.origin}/`)) {
    return <a {...props} href={href} onClick={event => { if (plainClick(event) && openChat(href)) event.preventDefault(); }}>{children}</a>;
  }
  if (path === null || bot === null) return <a {...props} href={href} target="_blank" rel="noreferrer">{children}</a>;
  const url = workspaceFileUrl(bot, path);
  const name = workspaceName(path);
  return (
    <a {...props} href={url} title={path} target="_blank" rel="noreferrer" onClick={event => {
      if (!open || !plainClick(event)) return;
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

/** A line of bold words is how bots mostly write the title of a section. */
function Paragraph({ node, ...props }: HTMLAttributes<HTMLParagraphElement> & ExtraProps) {
  const [only, more] = node?.children ?? [];
  const title = !more && only?.type === "element" && only.tagName === "strong";
  return <p {...props} className={title ? "title" : undefined} />;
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

function inlineText(from: number | null, mentions?: ReturnType<typeof replyMentions>) {
  function words(value: string, offset: number): ElementContent[] {
    if (!value) return [];
    const starts = from === null ? [] : wordStarts(value, from - offset);
    if (!starts.length) return [{ type: "text", value }];
    const result: ElementContent[] = [];
    if (starts[0]) result.push({ type: "text", value: value.slice(0, starts[0]) });
    starts.forEach((start, i) => {
      result.push({
        type: "element",
        tagName: "span",
        properties: { "data-word": offset + start },
        children: [{ type: "text", value: value.slice(start, starts[i + 1]) }],
      });
    });
    return result;
  }
  function split(node: ElementContent, link = false): ElementContent[] {
    if (!mentions && (node.position?.end.offset ?? 0) <= (from ?? 0)) return [node];
    if (node.type === "element" && node.tagName !== "code" && node.tagName !== "pre") {
      node.children = node.children.flatMap(child => split(child, link || node.tagName === "a"));
    }
    if (node.type !== "text" || node.position?.start.offset === undefined) return [node];
    const offset = node.position.start.offset;
    const tags = link ? [] : mentions?.(node.value);
    if (!tags?.length) return words(node.value, offset);
    let at = 0;
    const result: ElementContent[] = [];
    for (const tag of tags) {
      result.push(...words(node.value.slice(at, tag.start), offset + at));
      result.push({ type: "element", tagName: "span", properties: {}, data: { mention: tag }, children: [] });
      at = tag.start + tag.name.length + 1;
    }
    return result.concat(words(node.value.slice(at), offset + at));
  }
  return (tree: Root) => {
    for (const node of tree.children) if (node.type === "element") split(node);
  };
}

/** `growing` is for words still being written, `file` for a document, whose lines may be wrapped at a width. */
export default function RichText({ children, card = false, file = false, growing = false }: { children: string; card?: boolean; file?: boolean; growing?: boolean }) {
  const mentions = !card && children.includes("@") ? replyMentions(use(MentionBots), use(TurnMentions)) : undefined;
  const from = growing ? Math.max(0, children.length - REVEAL_TAIL) : null;
  return (
    <Markdown
      components={{ input: Checkbox, p: Paragraph, a: Link, img: Picture, pre: CodeBlock, table: Table, ...(mentions && { span: Span }) }}
      remarkPlugins={[GFM, remarkCjkFriendly, bareLinks, lineBreaks, unbroken, ...(file ? [] : [ownLines])]}
      urlTransform={(url) => (workspacePath(url) === null ? defaultUrlTransform(url) : url)}
      rehypePlugins={growing || mentions ? [[inlineText, from, mentions]] : undefined}
      disallowedElements={card ? ["img"] : undefined}
      unwrapDisallowed={card}
    >
      {growing ? settled(children) : children}
    </Markdown>
  );
}
