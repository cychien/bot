// What Chrome shows, read over its debugging port, so the bot learns that a site turned it away or wants a sign-in
// instead of telling the owner that the page is there.
import { setTimeout as delay } from "node:timers/promises";

/** A page as it is shown. */
export interface Page {
  /** Without its query, which can hold secrets. */
  url: string;
  title: string;
  /** Null when no server answered. */
  status: number | null;
  /** How its text begins. */
  text: string;
  loaded: boolean;
}

export interface Tab {
  id: string;
  webSocketDebuggerUrl: string;
}

/** Chrome opens its pages again whenever it starts, and each takes about 100 MB. */
const KEPT = 8;
const LOAD_MS = 8_000;
const LOOK_MS = 150;
const ANSWER_MS = 1_000;
const TITLE_LIMIT = 200;
const TEXT_LIMIT = 300;

/** A new tab is a blank page first. */
const SHOWN = `({
  url: location.href.split(/[?#]/)[0],
  title: document.title.slice(0, ${TITLE_LIMIT}),
  status: performance.getEntriesByType("navigation")[0]?.responseStatus || null,
  text: (document.body?.innerText ?? "").replace(/\\s+/g, " ").trim().slice(0, ${TEXT_LIMIT}),
  loaded: document.readyState === "complete" && location.href !== "about:blank",
})`;

/** Its open pages, the one used last first. None while it is not running. */
export async function tabs(port: number): Promise<Tab[]> {
  try {
    const listed = (await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(ANSWER_MS) })).json()) as (Tab & { type: string })[];
    return listed.filter(({ type }) => type === "page");
  } catch {
    return [];
  }
}

/** The page of the tab opened since `before`, once it has loaded or had the time to. */
export async function opened(port: number, before: readonly Tab[], now: () => number = Date.now): Promise<Page | null> {
  const known = new Set(before.map(({ id }) => id));
  const until = now() + LOAD_MS;
  let page: Page | null = null;
  while (now() < until) {
    const tab = (await tabs(port)).find(({ id }) => !known.has(id));
    if (tab) page = (await shown(tab)) ?? page;
    if (page?.loaded) break;
    await delay(LOOK_MS);
  }
  return page;
}

/** Closes all pages but those used last. Every visit opens one, so they would add up. */
export async function tidy(port: number): Promise<void> {
  for (const { id } of (await tabs(port)).slice(KEPT)) {
    await fetch(`http://127.0.0.1:${port}/json/close/${id}`, { signal: AbortSignal.timeout(ANSWER_MS) }).catch(() => {});
  }
}

/** Null when the tab did not answer, as while it moves to another page. */
function shown(tab: Tab): Promise<Page | null> {
  return new Promise((tell) => {
    const socket = new WebSocket(tab.webSocketDebuggerUrl);
    const end = (page: Page | null) => {
      clearTimeout(late);
      socket.close();
      tell(page);
    };
    const late = setTimeout(end, ANSWER_MS, null);
    socket.onopen = () => socket.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression: SHOWN, returnByValue: true } }));
    socket.onmessage = ({ data }) => end((JSON.parse(String(data)) as { result?: { result?: { value?: Page } } }).result?.result?.value ?? null);
    socket.onerror = () => end(null);
  });
}
