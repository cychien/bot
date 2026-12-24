// What a bot may ask of the Chrome that its owner lends it on this computer, in the words of the DevTools protocol. It
// gets websites and no more: no file, clipboard, camera or device of this computer, no setting of Chrome, and no way
// around the check on where this Chrome connects (lender.ts). Chrome updates itself and this does not, so whatever is not
// known here is refused.

export interface Command {
  id: number;
  method: string;
  params?: Params;
  sessionId?: string;
}

type Params = Record<string, unknown>;

/** A command goes on, maybe changed, or is answered here. */
export type Verdict = { pass: Command } | { answer: object } | { refuse: string };

/** Domains of the protocol that reach no further than a page. */
const OF_PAGES = new Set(["Accessibility", "Animation", "Audits", "CSS", "CacheStorage", "Console", "DOM", "DOMDebugger", "DOMSnapshot", "DOMStorage", "Debugger", "HeapProfiler", "IndexedDB", "LayerTree", "Log", "Overlay", "Performance", "PerformanceTimeline", "Profiler", "Runtime"]);

/** What is known of the domains that reach further. */
const KNOWN: Record<string, string> = {
  Browser: "close getVersion getWindowBounds getWindowForTarget setContentsSize setWindowBounds",
  Emulation:
    "clearDeviceMetricsOverride clearGeolocationOverride clearIdleOverride resetPageScaleFactor setAutoDarkModeOverride setCPUThrottlingRate setDefaultBackgroundColorOverride setDeviceMetricsOverride setDocumentCookieDisabled setEmitTouchEventsForMouse setEmulatedMedia setEmulatedVisionDeficiency setFocusEmulationEnabled setGeolocationOverride setIdleOverride setLocaleOverride setPageScaleFactor setScriptExecutionDisabled setScrollbarsHidden setTimezoneOverride setTouchEmulationEnabled setUserAgentOverride",
  Fetch: "continueRequest continueResponse continueWithAuth disable enable failRequest fulfillRequest getResponseBody takeResponseBodyAsStream",
  IO: "close read",
  Input: "cancelDragging dispatchDragEvent dispatchKeyEvent dispatchMouseEvent dispatchTouchEvent emulateTouchFromMouseEvent imeSetComposition insertText setInterceptDrags synthesizePinchGesture synthesizeScrollGesture synthesizeTapGesture",
  Inspector: "disable enable",
  Network:
    "clearBrowserCache clearBrowserCookies deleteCookies disable emulateNetworkConditions emulateNetworkConditionsByRule enable getAllCookies getCookies getRequestPostData getResponseBody overrideNetworkState searchInResponseBody setBlockedURLs setBypassServiceWorker setCacheDisabled setCookie setCookies setExtraHTTPHeaders setUserAgentOverride streamResourceContent",
  Page: "addScriptToEvaluateOnNewDocument bringToFront captureScreenshot captureSnapshot close createIsolatedWorld disable enable getAppManifest getFrameTree getLayoutMetrics getNavigationHistory getResourceContent getResourceTree handleJavaScriptDialog navigate navigateToHistoryEntry printToPDF reload removeScriptToEvaluateOnNewDocument resetNavigationHistory screencastFrameAck searchInResource setBypassCSP setDocumentContent setFontFamilies setFontSizes setInterceptFileChooserDialog setLifecycleEventsEnabled setWebLifecycleState startScreencast stopLoading stopScreencast",
  Security: "disable enable",
  Storage: "clearCookies clearDataForOrigin clearDataForStorageKey getCookies getStorageKey getUsageAndQuota setCookies",
  Target:
    "activateTarget attachToBrowserTarget attachToTarget autoAttachRelated closeTarget createBrowserContext createTarget detachFromTarget disposeBrowserContext getBrowserContexts getTargetInfo getTargets setAutoAttach setDiscoverTargets",
};
const known = new Set(Object.entries(KNOWN).flatMap(([domain, methods]) => methods.split(" ").map((method) => `${domain}.${method}`)));

/** The address of a web page as Chrome reads it, or null for any other, such as a file's or that of Chrome's settings. */
export function webAddress(address: unknown): string | null {
  if (address === "") return "about:blank";
  if (typeof address !== "string" || !URL.canParse(address)) return null;
  const { protocol, pathname, href } = new URL(address);
  if (protocol === "blob:") return pathname.startsWith("null/") || webAddress(pathname) ? href : null;
  if (protocol === "about:") return pathname === "blank" || pathname === "srcdoc" ? href : null;
  return protocol === "https:" || protocol === "http:" || protocol === "data:" ? href : null;
}

type Check = (params: Params) => Params | string;

/** One more would fill the owner's screen, over what they are at. */
const inWindow: Check = (params) => ((params.bounds as Params | undefined)?.windowState === "fullscreen" || params.windowState === "fullscreen" ? "A window here cannot fill the screen: your owner is at work on it." : params);

const toWeb = (then: Check = (params) => params): Check => (params) => {
  const url = webAddress(params.url);
  return url ? then({ ...params, url }) : "Only websites can be opened on your owner's computer.";
};
const flat: Check = (params) => (params.flatten === true ? params : "Only sessions with flatten set to true are supported here.");
const noFiles = (files: (params: Params) => unknown): Check => (params) => {
  const given = files(params) ?? [];
  return Array.isArray(given) && given.length === 0 ? params : "No file can be uploaded from your owner's computer.";
};

/** What else must hold for these: the parameters that go on, or why the command does not. */
const CHECKS: Record<string, Check> = {
  "Browser.setWindowBounds": inWindow,
  "DOM.setFileInputFiles": noFiles(({ files }) => files),
  "Fetch.continueRequest": (params) => (params.url === undefined ? params : toWeb()(params)),
  "Input.dispatchDragEvent": noFiles(({ data }) => (data as Params | undefined)?.files),
  "Input.dispatchKeyEvent": (params) => (/copy|cut|paste|yank/i.test(JSON.stringify(params.commands ?? [])) ? "The clipboard is your owner's. Insert text with Input.insertText instead." : params),
  // Otherwise it is of the owner's screen, which macOS would ask them about.
  "Page.captureScreenshot": ({ fromSurface: _, ...params }) => params,
  "Page.navigate": toWeb(),
  // Libraries turn it off once they have their file. The next click would then open a dialog of macOS before the owner.
  "Page.setInterceptFileChooserDialog": (params) => ({ ...params, enabled: true }),
  "Target.attachToTarget": flat,
  "Target.createBrowserContext": ({ disposeOnDetach, ...rest }) => (Object.keys(rest).length === 0 ? { disposeOnDetach } : "A context here connects as your owner's computer does, and has no settings of its own."),
  // Where the owner can see it, and behind what they are at.
  "Target.createTarget": toWeb(({ background: _, hidden: __, ...params }) => inWindow({ ...params, focus: false })),
  "Target.setAutoAttach": (params) => (params.autoAttach === false ? params : flat(params)),
};

/** Settled when Chrome starts (chrome.ts), and answered as if they were done, for libraries ask it of every Chrome. */
const SETTLED = new Set(["Browser.setDownloadBehavior", "Page.setDownloadBehavior"]);

export function judge({ id, method, params = {}, sessionId }: Command): Verdict {
  if (SETTLED.has(method)) return { answer: {} };
  if (!known.has(method) && (!OF_PAGES.has(method.split(".")[0]!) || method === "DOM.getFileInfo")) return { refuse: `${method} is not available in Chrome on your owner's computer.` };
  const checked = CHECKS[method]?.(params) ?? params;
  return typeof checked === "string" ? { refuse: checked } : { pass: { id, method, params: checked, sessionId } };
}
