import { ATTACHMENT_MAX_BYTES } from "../../src/clientwire";
import { extension, mediaType } from "../../src/fileTypes";

const KINDS = {
  image: "jpg jpeg png gif webp avif bmp ico apng",
  svg: "svg",
  markdown: "md markdown mdown mkd",
  html: "html htm",
  react: "jsx tsx",
  diagram: "mmd mermaid",
  table: "csv tsv",
  text: "txt text log rst",
  code: "json jsonl ndjson yaml yml toml xml ini cfg conf css scss less sql py js mjs cjs ts mts cts sh zsh bash ps1 rb rs go java kt swift c h cpp hpp cs php lua r diff patch graphql vue svelte dart scala pl tex",
  pdf: "pdf",
  document: "docx",
  sheet: "xlsx",
  slides: "pptx",
} as const;

/** What a running component's page tells its parent when nothing of it is left to see. */
export const BLANK = "preview-blank";

export type PreviewKind = keyof typeof KINDS | "video" | "audio";

const formats = new Map(Object.entries(KINDS).flatMap(([kind, list]) => list.split(" ").map(ext => [ext, kind as PreviewKind] as const)));
const byMime = new Map<string, PreviewKind>([
  ["image/svg+xml", "svg"], ["text/markdown", "markdown"], ["text/html", "html"], ["text/csv", "table"],
  ["text/tab-separated-values", "table"], ["application/pdf", "pdf"], ["application/json", "code"],
  ["text/plain", "text"], ["text/javascript", "code"], ["application/xml", "code"],
]);

/** The browser reads these piece by piece. Any other has to be whole in memory first. */
const PIECEMEAL = new Set<PreviewKind>(["video", "audio", "pdf", "image"]);

export function previewKind(file: { name: string; mime?: string; size?: number }): PreviewKind | undefined {
  const kind = fileKind(file);
  return kind && (PIECEMEAL.has(kind) || !isLarge(file)) ? kind : undefined;
}

export function readWhole(file: { name: string; mime?: string; size?: number }): boolean {
  const kind = previewKind(file);
  return kind !== undefined && !PIECEMEAL.has(kind);
}

export function isLarge({ size = 0 }: { size?: number }): boolean {
  return size > ATTACHMENT_MAX_BYTES;
}

export function fileKind({ name, mime = "" }: { name: string; mime?: string }): PreviewKind | undefined {
  const media = mediaType(name, mime);
  if (media) return media.startsWith("video/") ? "video" : "audio";
  if (/^image\/(jpeg|png|gif|webp|avif|bmp|apng)$/.test(mime)) return "image";
  return formats.get(extension(name)) ?? byMime.get(mime);
}

export function workspaceName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1).replace(/:\d+(?::\d+)?$/, "");
}
