// Photographs a preview's pages with Playwright, inside the jail: the browser runs the preview's JavaScript, so it holds
// no credential, and the jail, not the request allowlist, bounds what it reaches (the preview's own server shares its
// network). The allowlist keeps each shot to the preview: Chromium follows a redirect past it. Playwright lives in the
// root-owned TOOLS_DIR, so the box keeps no dependency on it.
import { pathToFileURL } from "node:url";
import type { Visit } from "./jail.ts";

export const TOOLS_DIR = "/opt/preview/tools";
export const VIEWPORT = { width: 1280, height: 800 };
export const NAVIGATION_MS = 30_000;
export const SETTLE_MS = 5_000;
export const MAX_PNG_BYTES = 8 * 1024 * 1024;

/** One line of the task's stdout per visit. */
export type ShotFrame = { visit: number; ok: true; png: string } | { visit: number; ok: false; why: string };

export function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

export function samePage(url: string, origin: string, path: string): boolean {
  try {
    const a = new URL(url);
    const b = new URL(path.split("#")[0]!, origin);
    return a.origin === b.origin && decodeURIComponent(a.pathname) === decodeURIComponent(b.pathname) && a.search === b.search;
  } catch {
    return false;
  }
}

/** Whether the sign-in route, the first URL of a visit's redirect chain, sent the reviewer on to `path`. */
export function signedIn(chain: readonly string[], origin: string, path: string): boolean {
  return chain.length >= 2 && samePage(chain[1]!, origin, path);
}

/** A request the page itself cancelled (a navigation, an AbortController) is not the server failing. */
export function brokenRequest(origin: string, url: string, resourceType: string, failure: string | null): boolean {
  return originOf(url) === origin && ["fetch", "xhr", "document"].includes(resourceType) && failure !== "net::ERR_ABORTED";
}

// Playwright's types are not a dependency of the box; these are the few members used.
/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = any;

async function visitOne(context: Any, visit: Visit, revision: string, allowed: ReadonlySet<string>): Promise<{ png: Buffer } | { why: string }> {
  const errors: string[] = [];
  const broken: string[] = [];
  const page = await context.newPage();
  const fail = (what: string) => ({ why: `${visit.name}: ${what}` });
  page.on("pageerror", (e: Error) => errors.push(String(e.message ?? e).split("\n")[0]!.slice(0, 200)));
  page.on("response", (r: Any) => {
    if (originOf(r.url()) === visit.origin && r.status() >= 400 && ["fetch", "xhr"].includes(r.request().resourceType())) {
      broken.push(`${r.request().method()} ${new URL(r.url()).pathname} answered ${r.status()}`);
    }
  });
  page.on("request", (request: Any) => {
    const from = request.redirectedFrom();
    if (from && !allowed.has(originOf(request.url()) ?? "")) broken.push(`${new URL(from.url()).pathname} redirected to ${originOf(request.url())}`);
  });
  page.on("requestfailed", (request: Any) => {
    const failure = request.failure()?.errorText ?? null;
    if (brokenRequest(visit.origin, request.url(), request.resourceType(), failure)) {
      broken.push(`${request.method()} ${new URL(request.url()).pathname} failed: ${failure}`);
    }
  });
  try {
    const answer = await page.goto(visit.url, { waitUntil: "load", timeout: NAVIGATION_MS });
    if (!answer || answer.status() >= 400) return fail(`the page answered ${answer ? answer.status() : "nothing"}`);
    if (originOf(answer.url()) !== visit.origin || originOf(page.url()) !== visit.origin) return fail(`the page left the preview for ${originOf(page.url())}`);
    if (visit.viaSignIn) {
      const chain: string[] = [];
      for (let request = answer.request(); request; request = request.redirectedFrom()) chain.unshift(request.url());
      if (!signedIn(chain, visit.origin, visit.path)) return fail(`the sign-in route did not sign the reviewer in and send them on to ${visit.path}`);
    }
    const served = (await answer.allHeaders())["x-preview-revision"];
    if (served && served !== revision) return fail(`the page is from revision ${served}, not ${revision}`);
    await page.waitForLoadState("networkidle", { timeout: SETTLE_MS }).catch(() => undefined);
    if (errors.length) return fail(`the page threw ${errors[0]}`);
    if (visit.stays && !samePage(page.url(), visit.origin, visit.path)) {
      const moved = new URL(page.url());
      return fail(`the page moved on to ${moved.pathname}${moved.search}; name the page it ends on`);
    }
    if (broken.length) return fail(broken[0]!);
    let png: Buffer;
    if (visit.selector !== null) {
      const found = page.locator(visit.selector);
      let count: number;
      try {
        count = await found.count();
      } catch {
        return fail(`${visit.selector} is not a valid CSS selector`);
      }
      if (count === 0) return fail(`nothing on the page matches ${visit.selector}`);
      if (count > 1) return fail(`${count} elements match ${visit.selector}; name one`);
      if (!(await found.isVisible())) return fail(`${visit.selector} is on the page but not visible`);
      png = await found.screenshot({ timeout: NAVIGATION_MS });
    } else {
      png = await page.screenshot({ fullPage: visit.fullPage, timeout: NAVIGATION_MS });
    }
    return png.length > MAX_PNG_BYTES ? fail(`the screenshot is over ${MAX_PNG_BYTES >> 20} MB`) : { png };
  } catch (error) {
    const message = String((error as Error).message ?? error).split("\n")[0]!;
    if ((error as Error).name === "TimeoutError") return fail(`the page did not load in ${NAVIGATION_MS / 1000} s`);
    return fail(`the browser could not open it (${message.slice(0, 160)})`);
  } finally {
    await page.close().catch(() => undefined);
  }
}

async function newContext(browser: Any, allowed: ReadonlySet<string>): Promise<Any> {
  const context = await browser.newContext({ viewport: VIEWPORT, acceptDownloads: false, serviceWorkers: "block" });
  await context.route("**/*", (route: Any) => {
    const url: string = route.request().url();
    return url.startsWith("data:") || url.startsWith("blob:") || allowed.has(originOf(url) ?? "") ? route.continue() : route.abort("blockedbyclient");
  });
  await context.routeWebSocket(/.*/, (ws: Any) => (allowed.has(originOf(ws.url().replace(/^ws/, "http")) ?? "") ? ws.connectToServer() : ws.close()));
  return context;
}

/** Every visit photographed, each group in a context of its own, so a signed-out request's shots carry no reviewer
 * session. A failure is a frame, never a throw, so the caller lists each one. */
export async function capture(visits: readonly Visit[], revision: string, allowed: readonly string[], emit: (frame: ShotFrame) => void, tools = TOOLS_DIR): Promise<void> {
  process.env.PLAYWRIGHT_BROWSERS_PATH = `${tools}/browsers`;
  const { chromium } = (await import(pathToFileURL(`${tools}/node_modules/playwright/index.mjs`).href)) as Any;
  const origins = new Set(allowed);
  // The jail is the sandbox: no_new_privs leaves Chromium's own setuid sandbox nothing to use.
  const browser = await chromium.launch({ chromiumSandbox: false });
  try {
    for (const group of ["smoke", "named"] as const) {
      const context = await newContext(browser, origins);
      try {
        for (const [i, visit] of visits.entries()) {
          if (visit.group !== group) continue;
          const shot = await visitOne(context, visit, revision, origins);
          emit("png" in shot ? { visit: i, ok: true, png: shot.png.toString("base64") } : { visit: i, ok: false, why: shot.why });
        }
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
}
