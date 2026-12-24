// What Chrome shows, read over its debugging port, so the bot learns that a site turned it away or wants a sign-in
// instead of telling the owner that the page is there.
import { setTimeout as delay } from "node:timers/promises";
import type { Cdp } from "./cdp.ts";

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
  /** Chrome's own word for what kept a server from answering, such as ERR_CONNECTION_RESET. */
  error: string | null;
  /** Of one that is refused: the site still looks at whether a person is there, and may open by itself. */
  checking: boolean;
  /** When it began, which tells it from the page before it at the same address. */
  since: number;
}

/** What a site answers that does not want this visitor. */
const REFUSALS = new Set([403, 429, 503, 999]);
/** How a connection ends where a site drops it instead. */
const DROPS = new Set(["ERR_CONNECTION_RESET", "ERR_CONNECTION_CLOSED", "ERR_CONNECTION_TIMED_OUT", "ERR_TIMED_OUT", "ERR_EMPTY_RESPONSE", "ERR_HTTP2_PROTOCOL_ERROR"]);

export const refused = ({ status, error }: Page) => REFUSALS.has(status ?? 0) || DROPS.has(error ?? "");

export interface Tab {
  id: string;
  webSocketDebuggerUrl: string;
}

/** Null for what is not there yet. */
export interface Opened {
  id: string | null;
  page: Page | null;
}

/** Chrome opens its pages again whenever it starts, and each takes about 100 MB. */
const KEPT = 8;
export const LOAD_MS = 8_000;
export const LOOK_MS = 150;
const ANSWER_MS = 1_000;
const TITLE_LIMIT = 200;
const TEXT_LIMIT = 300;

/** A new tab is a blank page first. */
export const SHOWN = `({
  url: location.href.split(/[?#]/)[0],
  title: document.title.slice(0, ${TITLE_LIMIT}),
  status: performance.getEntriesByType("navigation")[0]?.responseStatus || null,
  text: (document.body?.innerText ?? "").replace(/\\s+/g, " ").trim().slice(0, ${TEXT_LIMIT}),
  loaded: document.readyState === "complete" && location.href !== "about:blank",
  error: location.protocol === "chrome-error:" ? document.querySelector(".error-code")?.textContent || null : null,
  checking: "_cf_chl_opt" in window && !document.querySelector(".cf-error-details, #cf-error-details"),
  since: performance.timeOrigin,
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

/** The tab opened since `before`, and its page once that has loaded or had the time to. */
export async function opened(port: number, before: readonly Tab[], now: () => number = Date.now): Promise<Opened> {
  const known = new Set(before.map(({ id }) => id));
  const until = now() + LOAD_MS;
  let tab: Tab | undefined;
  let page: Page | null = null;
  while (now() < until) {
    tab = (await tabs(port)).find(({ id }) => !known.has(id));
    if (tab) page = (await shown(tab)) ?? page;
    if (page?.loaded) break;
    await delay(LOOK_MS);
  }
  return { id: tab?.id ?? null, page };
}

/** What a tab shows, or null while it moves to another page. */
export async function read(chrome: Cdp, sessionId: string): Promise<Page | null> {
  const { result } = await chrome.call<{ result: { value?: Page } }>("Runtime.evaluate", { expression: SHOWN, returnByValue: true }, sessionId);
  return result.value ?? null;
}

/** The tab's page once it is `there`, or had the time to be. */
export async function settled(chrome: Cdp, targetId: string, there: (page: Page) => boolean, withinMs = LOAD_MS): Promise<Page | null> {
  let page: Page | null = null;
  try {
    const { sessionId } = await chrome.call<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
    for (const until = Date.now() + withinMs; !(page && there(page)) && Date.now() < until; await delay(LOOK_MS)) page = (await read(chrome, sessionId)) ?? page;
    await chrome.call("Target.detachFromTarget", { sessionId });
  } catch {
    // It was closed meanwhile.
  }
  return page;
}

/** Closes all pages but those used last. Every visit opens one, so they would add up. */
export async function tidy(port: number, kept = KEPT): Promise<void> {
  for (const { id } of (await tabs(port)).slice(kept)) {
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
