import assert from "node:assert/strict";
import { test } from "node:test";
import { judge, webAddress } from "../src/allowed.ts";

const ask = (method: string, params?: Record<string, unknown>) => judge({ id: 1, method, params });
const passed = (method: string, params?: Record<string, unknown>) => {
  const verdict = ask(method, params);
  assert.ok("pass" in verdict, `${method} ${JSON.stringify(params)}`);
  return verdict.pass.params;
};
const refuses = (method: string, params?: Record<string, unknown>) => assert.ok("refuse" in ask(method, params), `${method} ${JSON.stringify(params)}`);

test("a website is one by its address as Chrome reads it", () => {
  for (const [address, as] of [
    ["https://example.com", "https://example.com/"],
    ["HTTP://Example.com/a b", "http://example.com/a%20b"],
    ["", "about:blank"],
    ["about:blank#x", "about:blank#x"],
    ["data:text/html,hi", "data:text/html,hi"],
    ["blob:https://example.com/1", "blob:https://example.com/1"],
  ]) assert.equal(webAddress(address), as, address);
  for (const address of [
    "file:///etc/hosts", " FILE:///etc/hosts", "f\tile:///etc/hosts", "view-source:https://example.com", "view-source:file:///etc/hosts", "blob:file:///etc/hosts", "filesystem:file:///x", "chrome://settings", "chrome-extension://a/b",
    "devtools://devtools", "about:settings", "javascript:alert(1)", "ftp://example.com", "example.com", null, 7, ["https://example.com"],
  ]) assert.equal(webAddress(address), null, String(address));
});

test("a bot opens websites, in the back, and gets nothing of this computer", () => {
  assert.deepEqual(passed("Target.createTarget", { url: "https://example.com", background: false, hidden: true, newWindow: true }), { url: "https://example.com/", newWindow: true, focus: false });
  assert.deepEqual(passed("Page.navigate", { url: "https://example.com", frameId: "f" }), { url: "https://example.com/", frameId: "f" });
  assert.deepEqual(passed("Fetch.continueRequest", { requestId: "r" }), { requestId: "r" });
  for (const url of ["file:///etc/hosts", "chrome://settings", undefined]) for (const method of ["Target.createTarget", "Page.navigate"]) refuses(method, { url });
  refuses("Fetch.continueRequest", { requestId: "r", url: "file:///etc/hosts" });

  passed("DOM.setFileInputFiles", { files: [] });
  passed("Input.dispatchDragEvent", { data: { items: [] } });
  refuses("DOM.setFileInputFiles", { files: ["/etc/hosts"] });
  refuses("DOM.setFileInputFiles", { files: "/etc/hosts" });
  refuses("Input.dispatchDragEvent", { data: { items: [], files: ["/etc/hosts"] } });
  assert.deepEqual(passed("Page.setInterceptFileChooserDialog", { enabled: false }), { enabled: true });

  passed("Input.dispatchKeyEvent", { type: "keyDown", commands: ["selectAll"] });
  for (const command of ["paste", "pasteAndMatchStyle", "Copy", "cut", "yank"]) refuses("Input.dispatchKeyEvent", { type: "keyDown", commands: [command] });
});

test("a bot does not get around the check on where its Chrome connects", () => {
  assert.deepEqual(passed("Target.createBrowserContext", { disposeOnDetach: true }), { disposeOnDetach: true });
  for (const settings of [{ proxyServer: "direct://" }, { proxyBypassList: "*" }, { originsWithUniversalNetworkAccess: ["https://example.com"] }, { somethingNew: true }]) refuses("Target.createBrowserContext", settings);
  for (const method of ["Network.loadNetworkResource", "Target.exposeDevToolsProtocol", "Target.sendMessageToTarget", "Target.setRemoteLocations", "Extensions.loadUnpacked", "Tethering.bind"]) refuses(method);
});

test("a session that would hide what is said in it is refused", () => {
  passed("Target.attachToTarget", { targetId: "t", flatten: true });
  passed("Target.setAutoAttach", { autoAttach: false, waitForDebuggerOnStart: false });
  refuses("Target.attachToTarget", { targetId: "t" });
  refuses("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: false });
});

test("no window fills the owner's screen, and no picture is of it", () => {
  passed("Browser.setWindowBounds", { windowId: 1, bounds: { width: 900 } });
  refuses("Browser.setWindowBounds", { windowId: 1, bounds: { windowState: "fullscreen" } });
  refuses("Target.createTarget", { url: "https://example.com", newWindow: true, windowState: "fullscreen" });
  assert.deepEqual(passed("Page.captureScreenshot", { format: "jpeg", fromSurface: false }), { format: "jpeg" });
});

test("what is settled for good is answered as if it were done, and what is not known is refused", () => {
  assert.deepEqual(ask("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: "/" }), { answer: {} });
  for (const method of ["Browser.grantPermissions", "Browser.setPermission", "Page.somethingNew", "SomethingNew.enable", "DOM.getFileInfo", "constructor", "__proto__.x", ""]) refuses(method);
  for (const method of ["Runtime.evaluate", "DOM.getDocument", "Accessibility.getFullAXTree", "Network.getCookies"]) passed(method);
});
