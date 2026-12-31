import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { attachFile, OpenedFiles } from "../src/artifacts.ts";
import type { Page } from "../src/desktop/chrome.ts";
import type { Way } from "../src/desktop/visits.ts";
import { type OwnerFrame, OwnerTools, type Screen, TOOLS, answer } from "../src/owner.ts";

const S = "0d7f3a52-6a8e-4c0b-9b0e-2f5d1c3e4a6b";

function harness(turn: string | null = "turn-1") {
  const frames: object[] = [];
  const turnOf = (session: string) => (session === S ? turn : null);
  return { frames, ask: (message: object) => answer(message, S, turnOf, (f) => frames.push(f)) };
}

test("answers the MCP handshake and lists the chat tools", () => {
  const { ask } = harness();
  assert.deepEqual(ask({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }), {
    jsonrpc: "2.0",
    id: 1,
    result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "chat", version: "1" } },
  });
  assert.equal(ask({ jsonrpc: "2.0", method: "notifications/initialized" }), null);
  const listed = ask({ jsonrpc: "2.0", id: 2, method: "tools/list" }) as { result: { tools: { name: string }[] } };
  assert.deepEqual(listed.result.tools.map((t) => t.name), ["ask_user", "notify_user", "open_screen", "attach_file", "open_worktree"]);
  assert.deepEqual(ask({ jsonrpc: "2.0", id: 3, method: "resources/list" }), { jsonrpc: "2.0", id: 3, error: { code: -32601, message: "No method resources/list." } });
});

test("ask_user sends the question for the session's running turn and tells the bot to end its turn", () => {
  const { frames, ask } = harness();
  const reply = ask({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "ask_user", arguments: { question: " Which market? ", options: ["Taiwan", " ", "Japan"], multiSelect: true } } });
  assert.deepEqual(frames, [{ t: "ask", turn: "turn-1", question: "Which market?", options: ["Taiwan", "Japan"], multi: true }]);
  assert.deepEqual(reply, {
    jsonrpc: "2.0",
    id: 4,
    result: { content: [{ type: "text", text: "The question is on the owner's screen, and their phone was notified. Their answer arrives as their next message, so end your turn now. Close with what they should know that the card does not say, if anything; do not repeat the card." }] },
  });
  ask({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "ask_user", arguments: { question: "Go?", options: ["Yes"], multiSelect: true } } });
  assert.deepEqual(frames.at(-1), { t: "ask", turn: "turn-1", question: "Go?", options: ["Yes"], multi: false });
});

test("a device request is one input with its own control, never a screen handoff or a choice", () => {
  const { frames, ask } = harness();
  const call = (args: object) => (ask({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "ask_user", arguments: { question: "Where should I look?", screen: false, ...args } } }) as { result: { isError?: boolean } }).result;
  for (const args of [{ share: "contacts" }, { share: "location", screen: true }, { share: "photo", onOwnersComputer: true }, { share: "files", options: ["OK"] }, { share: "folder", multiSelect: true }]) {
    assert.equal(call(args).isError, true);
  }
  assert.equal(frames.length, 0);
  for (const share of ["location", "files", "photo"]) {
    assert.ok(!call({ share }).isError);
    assert.deepEqual(frames.at(-1), { t: "ask", turn: "turn-1", question: "Where should I look?", options: [], multi: false, share });
  }
});

test("ask_user carries what the owner needs to know to answer, and says when it is too long instead of cutting it", () => {
  const { frames, ask } = harness();
  const call = (args: object) => (ask({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "ask_user", arguments: args } }) as { result: { isError?: boolean; content: { text: string }[] } }).result;
  call({ question: "Deploy now?", context: " **3 tests fail**, and payment is a stub.\n", options: ["Fix first", "Deploy"] });
  assert.deepEqual(frames, [{ t: "ask", turn: "turn-1", question: "Deploy now?", context: "**3 tests fail**, and payment is a stub.", options: ["Fix first", "Deploy"], multi: false }]);
  call({ question: "Deploy now?", context: "  " });
  assert.deepEqual(frames.at(-1), { t: "ask", turn: "turn-1", question: "Deploy now?", options: [], multi: false });
  assert.deepEqual([call({ question: "x".repeat(2001) }), call({ question: "Go?", context: "x".repeat(8001) })].map((r) => [r.isError, r.content[0]!.text]), [
    [true, "A question takes at most 2000 characters. Put the rest in context."],
    [true, "context takes at most 8000 characters. Keep what the owner needs to answer."],
  ]);
  assert.equal(frames.length, 2);
});

test("work the owner left to the bot asks them only for a step nobody else can take", () => {
  const told: string[] = [];
  const tell = (frame: OwnerFrame) => told.push(frame.t === "ask" ? frame.question : frame.text);
  const call = (name: string, args: object) =>
    (answer({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, S, () => "turn-1", tell, undefined, undefined, true) as { result: { isError?: boolean; content: { text: string }[] } }).result;
  const refused = call("ask_user", { question: "Tabs or spaces?", options: ["Tabs", "Spaces"], screen: false });
  assert.equal(refused.isError, true);
  assert.equal(call("ask_user", { question: "Where?", screen: false, share: "location" }).isError, true);
  assert.match(refused.content[0]!.text, /^Nothing was asked\. .* decide it yourself/);
  call("ask_user", { question: "Sign in?", screen: true, screenAction: "owner_choice" });
  call("ask_user", { question: "Pay?", screen: false, onOwnersComputer: true, screenAction: "other" });
  call("notify_user", { message: "Add the key." });
  assert.deepEqual(told, ["Sign in?", "Pay?", "Add the key."]);
});

test("notify_user sends a note and lets the bot go on; a bad call or no running turn is an error to the bot", () => {
  const { frames, ask } = harness();
  ask({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "notify_user", arguments: { message: "PR #12 is ready." } } });
  assert.deepEqual(frames, [{ t: "notify", turn: "turn-1", text: "PR #12 is ready." }]);
  const call = (name: string, args: object) => (ask({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: args } }) as { result: { isError?: boolean; content: { text: string }[] } }).result;
  assert.deepEqual(call("ask_user", { question: "" }), { content: [{ type: "text", text: "ask_user needs a question." }], isError: true });
  assert.equal(call("ask_user", { question: "Pick", options: ["1", "2", "3", "4", "5", "6", "7", "8", "9"] }).isError, true);
  assert.equal(call("notify_user", {}).isError, true);
  assert.equal(call("nope", {}).isError, true);
  assert.equal(frames.length, 1);
  const idle = harness(null);
  const result = (idle.ask({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "notify_user", arguments: { message: "hi" } } }) as { result: { isError: boolean } }).result;
  assert.equal(result.isError, true);
  assert.deepEqual(idle.frames, []);
});

test("open_worktree is answered for the chat that asks, in the owner's terminal too, where no turn runs", async () => {
  const asked: unknown[] = [];
  const open = (made: { ok: boolean; text: string } | undefined, args: object) =>
    answer({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "open_worktree", arguments: args } }, S, () => null, () => {}, undefined, undefined, false,
      made && (async (session, given) => (asked.push([session, given]), made)));
  assert.deepEqual(await open({ ok: true, text: "Make this change in x." }, { repo: "shop", name: "red" }), { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "Make this change in x." }] } });
  assert.deepEqual(await open({ ok: false, text: "No." }, {}), { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "No." }], isError: true } });
  assert.deepEqual(asked, [[S, { repo: "shop", name: "red" }], [S, {}]]);
  assert.match(JSON.stringify(await open(undefined, {})), /no worktrees/);
});

test("the server answers only a session path with the secret, on localhost", async () => {
  const frames: object[] = [];
  const tools = new OwnerTools((session) => (session === S ? "turn-1" : null), (f) => frames.push(f));
  const { url, secret } = await tools.listen();
  try {
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
    const post = (path: string, auth: string | null, body: object | string) =>
      fetch(`${url}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(auth ? { authorization: `Bearer ${auth}` } : {}) },
        body: typeof body === "string" ? body : JSON.stringify(body),
      });
    const call = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "notify_user", arguments: { message: "Look" } } };
    assert.equal((await post(`/mcp/${S}`, null, call)).status, 401);
    assert.equal((await post(`/mcp/${S}`, "x".repeat(secret.length), call)).status, 401);
    assert.equal((await post("/mcp/not-a-session", secret, call)).status, 401);
    assert.equal((await post(`/mcp/${S}`, secret, "{")).status, 400);
    assert.equal((await post(`/mcp/${S}`, secret, { jsonrpc: "2.0", method: "notifications/initialized" })).status, 202);
    const ok = await post(`/mcp/${S}`, secret, call);
    assert.equal(ok.status, 200);
    assert.equal(((await ok.json()) as { result: { content: { text: string }[] } }).result.content[0]!.text, "The owner's phone was notified. Keep working.");
    assert.deepEqual(frames, [{ t: "notify", turn: "turn-1", text: "Look" }]);
  } finally {
    tools.close();
  }
});

describe("the screen", () => {
  function machine(open: Screen["open"] = async () => null, lent = false, chrome: ReturnType<Screen["chrome"]> = "not lent") {
    const frames: object[] = [];
    const did: unknown[] = [];
    const screen: Screen = {
      open: (session, url) => (did.push(["open", session, url]), open(session, url)),
      openThere: (url) => (did.push(["open there", url]), open(S, url)),
      lent: () => lent,
      chrome: () => chrome,
      asked: () => void did.push("asked"),
    };
    const call = async (name: string, args: object) =>
      ((await answer({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, S, () => "turn-1", (f) => frames.push(f), undefined, screen)) as { result: { isError?: boolean; content: { text: string }[] } }).result;
    return { frames, did, call };
  }

  test("open_screen sends the bot to its connections before a sign-in", () => {
    const { description } = TOOLS.find((tool) => tool.name === "open_screen")!;
    assert.match(description, /first check bucky\.list_settings with kind connector/);
    assert.match(description, /official API docs.*request_connector/);
    assert.doesNotMatch(description, /site that needs the owner to sign in/);
  });

  test("open_screen turns it on, opens a page, and says how to drive it", async () => {
    const { did, call } = machine();
    const plain = await call("open_screen", {});
    const page = await call("open_screen", { url: "https://example.com" });
    assert.deepEqual(did, [["open", S, null], ["open", S, "https://example.com/"]]);
    for (const part of ["DISPLAY=:10", "1280x800", "http://127.0.0.1:9222"]) assert.ok(plain.content[0]!.text.includes(part), part);
    assert.match(plain.content[0]!.text, /previous login expired.*request_connector/);
    assert.equal(page.content[0]!.text, `Chrome is still opening https://example.com/.\n\n${plain.content[0]!.text}`);
  });

  test("open_screen says what the page shows, so the bot does not call a refusal a success", async () => {
    const page = { url: "https://shop.example/", title: "", status: 200, text: "", loaded: true, error: null, checking: false, since: 1 };
    const said = async (shown: Partial<Page>, way: Way = "direct") => (await machine(async () => ({ page: { ...page, ...shown }, way })).call("open_screen", { url: "https://shop.example/cart?id=7" })).content[0]!.text.split("\n")[0];
    assert.equal(await said({ title: "Cart", text: "Your cart is empty" }), 'Chrome shows https://shop.example/ (HTTP 200), titled "Cart". It says: "Your cart is empty"');
    assert.match(await said({ status: 403, text: "You have been blocked" }), /^Chrome shows https:\/\/shop\.example\/ \(HTTP 403\)\. It says: "You have been blocked"/);
    assert.equal(await said({ loaded: false }), "Chrome shows https://shop.example/ (HTTP 200, still loading).");
    assert.equal(await said({ url: "chrome-error://chromewebdata/", title: "shop.example", status: null, text: "This site can’t be reached" }), 'Chrome could not open https://shop.example/cart?id=7. It says: "This site can’t be reached"');
    assert.equal(await said({ title: "Cart" }, "owner"), `Chrome shows https://shop.example/ (HTTP 200), titled "Cart". The site refuses this machine's address, so Chrome reaches it through the owner's computer.`);
    assert.match(await said({ url: "chrome-error://chromewebdata/", status: null, text: "ERR_SOCKS_CONNECTION_FAILED" }, "away"), /^Chrome could not open https:\/\/shop\.example\/cart\?id=7\. The site refuses this machine's address\. It opens through the owner's computer, which is not connected now/);
    assert.match(await said({ status: 403, text: "Blocked" }, "refused"), /^Chrome shows https:\/\/shop\.example\/ \(HTTP 403\)\. It says: "Blocked" The site refused the owner's connection as well\./);
  });

  test("open_screen says where a site that turns this machine away may open, and how to drive it there", async () => {
    const page = { url: "https://shop.example/", title: "", status: 403, text: "", loaded: true, error: null, checking: false, since: 1 };
    const said = async (chrome: ReturnType<Screen["chrome"]>, way: Way, more: Partial<Page> = {}) => (await machine(async () => ({ page: { ...page, ...more }, way }), false, chrome).call("open_screen", { url: page.url })).content[0]!.text;
    assert.match(await said("not lent", "direct"), /They can let you use it in Settings of the Bucky app for the Mac\.\n\nThe screen is on/);
    assert.match(await said("away", "refused"), /but Bucky is not open there now\.\n\nThe screen is on/);
    assert.match(await said("lent", "refused"), /did not answer\.\n\nThe screen is on/);
    assert.doesNotMatch(await said("not lent", "direct", { status: 200 }), /Mac/);
    const there = await said("lent", "there", { status: 200 });
    assert.match(there, /^Chrome shows https:\/\/shop\.example\/ \(HTTP 200\)\.\n\nThat is Chrome on the owner's computer/);
    assert.match(there, /http:\/\/127\.0\.0\.1:9241/);
    assert.match(there, /previous login expired.*request_connector/);
    assert.doesNotMatch(there, /DISPLAY/);
  });

  test("open_screen goes to Chrome on the owner's computer when asked to, where they lend it", async () => {
    const url = "https://shop.example/";
    const page = { url, title: "", status: 200, text: "", loaded: true, error: null, checking: false, since: 1 };
    const { did, call } = machine(async () => ({ page, way: "there" }), false, "lent");
    assert.match((await call("open_screen", { url, onOwnersComputer: true })).content[0]!.text, /^Chrome shows/);
    assert.deepEqual(did, [["open there", url]]);
    for (const [chrome, why] of [["not lent", /Settings of the Bucky app/], ["away", /not open there now/]] as const) {
      const { did, call } = machine(async () => null, false, chrome);
      const answer = await call("open_screen", { url, onOwnersComputer: true });
      assert.equal(answer.isError, true);
      assert.match(answer.content[0]!.text, why);
      assert.deepEqual(did, []);
    }
    assert.match((await machine(async () => null, false, "lent").call("open_screen", { url, onOwnersComputer: true })).content[0]!.text, /did not answer\. Try again\./);
  });

  test("open_screen says that a refused page loads again only where the owner lends their connection", async () => {
    const said = async (lent: boolean) => (await machine(async () => null, lent).call("open_screen", {})).content[0]!.text;
    assert.match(await said(true), /loads again through the owner's computer by itself/);
    assert.doesNotMatch(await said(false), /owner's computer/);
  });

  test("open_screen takes only web addresses, and says what went wrong", async () => {
    const { did, call } = machine(async () => {
      throw new Error("Chrome did not start.");
    });
    for (const url of ["file:///etc/passwd", "--gpu-launcher=sh", "javascript:alert(1)", "", 7]) assert.equal((await call("open_screen", { url })).isError, true);
    assert.deepEqual(did, []);
    assert.deepEqual(await call("open_screen", {}), { content: [{ type: "text", text: "The screen could not be turned on. Chrome did not start." }], isError: true });
  });

  test("open_screen answers before a harness gives up on it, while the machine is still set up", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { call } = machine(() => new Promise(() => {}));
    const reply = call("open_screen", {});
    t.mock.timers.tick(45_000);
    assert.match((await reply).content[0]!.text, /Call open_screen again/);
  });

  test("a screen handoff must account for lasting access before it reaches the owner", async () => {
    for (const target of [{ screen: true }, { screen: false, onOwnersComputer: true }]) {
      const { frames, did, call } = machine(async () => null, false, "lent");
      const ask = (extra: object) => call("ask_user", { ...target, question: "請登入", ...extra });
      for (const extra of [{}, { screenAction: "expired" }, { screenAction: "connect" }, { screenAction: "browser_only", context: " " }]) {
        const blocked = await ask(extra);
        assert.equal(blocked.isError, true);
        assert.match(blocked.content[0]!.text, /Nothing was asked.*(?:request_connector|official docs)/);
      }
      assert.deepEqual(frames, []);
      assert.deepEqual(did, []);
      const context = "會員中心沒有提供查詢私人課表的 API。";
      await ask({ screenAction: "browser_only", context });
      assert.deepEqual(frames, [{ t: "ask", turn: "turn-1", question: "請登入", context, multi: false, options: ["Done"], ...(target.screen ? { screen: true } : { chrome: true }) }]);
    }
  });

  test("a question about the screen keeps it on for the owner and always has something to tap", async () => {
    const { frames, did, call } = machine();
    const setup = { question: "Set up read access?", context: "I can create and save a read-only key for this library in Connections.", options: ["Create and save", "Cancel"] };
    await call("ask_user", { ...setup, screen: true, screenAction: "connect" });
    await call("ask_user", { question: "Solved it?", screen: true, screenAction: "other", options: ["Yes", "No"] });
    await call("ask_user", { question: "Which plan?", screen: false });
    assert.deepEqual(frames, [
      { t: "ask", turn: "turn-1", ...setup, multi: false, screen: true },
      { t: "ask", turn: "turn-1", question: "Solved it?", options: ["Yes", "No"], multi: false, screen: true },
      { t: "ask", turn: "turn-1", question: "Which plan?", options: [], multi: false },
    ]);
    assert.deepEqual(did, ["asked", "asked"]);
  });

  test("a question about Chrome on the owner's computer says so, where they lend it", async () => {
    const ask = async (chrome: ReturnType<Screen["chrome"]>, more = {}) => {
      const { frames, call } = machine(async () => null, false, chrome);
      await call("ask_user", { question: "Sign in to Dcard, please.", screen: false, onOwnersComputer: true, screenAction: "owner_choice", ...more });
      return frames;
    };
    const asked = { t: "ask", turn: "turn-1", question: "Sign in to Dcard, please.", multi: false };
    assert.deepEqual(await ask("lent"), [{ ...asked, options: ["Done"], chrome: true }]);
    assert.deepEqual(await ask("away"), [{ ...asked, options: ["Done"], chrome: true }]);
    assert.deepEqual(await ask("not lent"), [{ ...asked, options: [] }]);
    assert.deepEqual(await ask("lent", { screen: true }), [{ ...asked, options: ["Done"], screen: true }]);
  });

  test("a question says whether it is about the screen, or the owner would not learn where to go", async () => {
    const { frames, call } = machine();
    assert.deepEqual(await call("ask_user", { question: "Sign in to GitHub, please." }), {
      content: [{ type: "text", text: "Say with screen, true or false, whether the owner first has to do something on this computer's screen." }],
      isError: true,
    });
    assert.deepEqual(frames, []);
  });
});

test("attach_file sends the complete workspace file for this turn and rejects an escaping symlink", async () => {
  const folder = await mkdtemp(join(tmpdir(), "box-attach-"));
  const project = { name: "sample", dir: join(folder, "work") };
  const config = { desk: new URL("wss://desk.example/v1/box/connect"), botToken: "bot-token", project };
  const transmitted: { url: string; body: string | undefined }[] = [];
  const tools = new OwnerTools(
    session => session === S ? "turn-1" : null,
    () => {},
    undefined,
    (turn, path) => attachFile(config, turn, path, async (url, init) => {
      transmitted.push({ url: String(url), body: init?.body?.toString() });
      return Response.json({ key: "uploaded", name: "result.csv", size: 6 });
    }),
  );
  try {
    await mkdir(project.dir);
    await writeFile(join(project.dir, "result.csv"), "one,2\n");
    await writeFile(join(folder, "outside"), "private");
    await symlink(join(folder, "outside"), join(project.dir, "outside"));
    const { url, secret } = await tools.listen();
    const call = async (path: string) => {
      const r = await fetch(`${url}/mcp/${S}`, {
        method: "POST", headers: { authorization: `Bearer ${secret}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "attach_file", arguments: { path } } }),
      });
      return (await r.json() as { result: { isError?: boolean } }).result;
    };
    assert.equal((await call("outside")).isError, true);
    assert.equal((await call("result.csv")).isError, undefined);
    assert.equal((await call("result.csv")).isError, undefined);
    assert.equal(transmitted.length, 2);
    assert.deepEqual(transmitted[0], transmitted[1]);
    assert.match(transmitted[0]!.url, /^https:\/\/desk\.example\/v1\/box\/artifacts\?turn=turn-1&/);
    assert.equal(transmitted[0]!.body, "one,2\n");
  } finally {
    tools.close();
    await rm(folder, { recursive: true, force: true });
  }
});

test("a file the owner opens from a link is sent as it is now, or the answer says why not", async () => {
  const folder = await mkdtemp(join(tmpdir(), "box-file-"));
  const project = { name: "sample", dir: join(folder, "work") };
  const config = { desk: new URL("wss://desk.example/v1/box/connect"), botToken: "bot-token", project };
  const sent: { query: URLSearchParams; type: string | undefined; body: string | undefined }[] = [];
  let answer = () => Response.json({ key: "k", name: "n", size: Buffer.byteLength(sent.at(-1)!.body!) });
  const files = new OpenedFiles(config, async (url, init) => {
    sent.push({ query: new URL(String(url)).searchParams, type: new Headers(init?.headers).get("content-type") ?? undefined, body: init?.body?.toString() });
    return answer();
  });
  const open = (path: string, id = "ask-1") => files.send({ id, path });
  try {
    await mkdir(join(project.dir, "notes"), { recursive: true });
    await writeFile(join(project.dir, "notes", "筆記.md"), "# 你好\n");
    await writeFile(join(project.dir, "app.ts"), "export {};\n");
    await writeFile(join(project.dir, "data.bin"), Buffer.from([0x50, 0x4b, 0]));
    await writeFile(join(folder, "secret"), "private");
    await symlink(join(folder, "secret"), join(project.dir, "secret"));
    for (const path of ["notes/筆記.md", join(project.dir, "app.ts"), "app.ts:12", "app.ts:12:3", "data.bin"]) assert.equal(await open(path), null, path);
    assert.deepEqual(sent.map((s) => [s.query.get("ask"), s.query.get("name"), s.type]), [
      ["ask-1", "筆記.md", "text/plain"], ["ask-1", "app.ts", "text/plain"], ["ask-1", "app.ts", "text/plain"], ["ask-1", "app.ts", "text/plain"], ["ask-1", "data.bin", undefined],
    ]);
    assert.equal(sent[1]!.query.get("id"), sent[2]!.query.get("id"));
    assert.deepEqual(await Promise.all(["secret", "../secret", "notes", "gone.md", "gone.md:4"].map((path) => open(path, path))), [
      "This file is outside the bot's workspace.", "This file is outside the bot's workspace.",
      "This link leads to a folder. Open the terminal to look inside it.",
      "There is no such file in the bot's workspace now.", "There is no such file in the bot's workspace now.",
    ]);
    assert.equal(sent.length, 5);
    answer = () => Response.json({ error: "Attachments are not set up." }, { status: 503 });
    assert.equal(await open("app.ts"), "Attachments are not set up.");
    answer = () => { throw new Error("offline"); };
    assert.equal(await open("app.ts"), "The bot's machine could not send this file. Try again in a moment.");
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
