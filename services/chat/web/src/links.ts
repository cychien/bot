import { createContext } from "react";

const SCHEME = /^[a-z][a-z\d+.-]*:/i;
/** "app.ts:12" names a line of a file, though a URL parser reads "app.ts" as a scheme. */
const FILE_LINE = /^[^:/]+\.[a-z\d]+:\d+(?::\d+)?$/i;

/** The file on the bot's machine a link in its words names, or null for a link to the web or this page. */
export function workspacePath(href: string): string | null {
  const path = href.replace(/^file:\/\//i, "").replace(/[?#].*$/, "");
  if (!path || path.startsWith("//") || (SCHEME.test(path) && !FILE_LINE.test(path))) return null;
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

export function workspaceFileUrl(bot: string, path: string): string {
  return `/v1/client/bots/${encodeURIComponent(bot)}/file?path=${encodeURIComponent(path)}`;
}

/** False when the link names no chat of this app. */
export const OpenChat = createContext<(href: string) => boolean>(() => false);

export function plainClick(event: { button: number; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean }): boolean {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}
