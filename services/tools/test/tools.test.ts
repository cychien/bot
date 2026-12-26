import { env, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { beforeEach, describe, expect, it } from "vitest";
import type { Decided } from "../../gateway/src/contract";
import { INSTRUCTIONS, RESULT_LIMIT, type ToolSession } from "../src/session";
import type { FakeState } from "./fake-gateway";

interface FakeControls {
  reset(): Promise<void>;
  snapshot(): Promise<FakeState>;
  settle(id: string, status: Decided["status"]): Promise<boolean>;
  revoke(machine: string): Promise<void>;
  issue(token: string, machine: string): Promise<void>;
  useUpTime(message: string): Promise<void>;
}

// SHA-256 of the fake gateway's bot tokens, from Python's hashlib.
const LAPTOP = "af964ba4847fc1f9cc6f592f2cdbcc05e6bf0d1b6a17fad62d1fe6a733c5aea2";
const SPRITE = "63d9e402352c7b9ab8fcb46024dd70d1d1b14012076c19a29688fba69af85fb1";
const LAPTOP_REISSUED = "78f3633bb7be0b5ae86bae41b99a32cd611f69a1e1a2549367d2e994e8395ee2";

const fake = env.GATEWAY as unknown as FakeControls;

interface Opts {
  token?: string | null;
  session?: string;
}

let ids = 0;

function post(body: unknown, { token = "bot-laptop", session }: Opts = {}): Promise<Response> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token !== null) headers.authorization = `Bearer ${token}`;
  if (session) headers["x-session"] = session;
  return exports.default.fetch(new Request("https://tools.test/mcp", { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) }));
}

interface Called {
  isError: boolean;
  out: Record<string, unknown>;
  text: string;
}

async function tool(name: string, args: unknown, opts: Opts = {}): Promise<Called> {
  const response = await post({ jsonrpc: "2.0", id: ++ids, method: "tools/call", params: { name, arguments: args } }, opts);
  expect(response.status).toBe(200);
  const reply = (await response.json()) as { result: { content: Array<{ text: string }>; structuredContent: Record<string, unknown>; isError: boolean } };
  return { isError: reply.result.isError, out: reply.result.structuredContent, text: reply.result.content[0].text };
}

function newSession(): string {
  return crypto.randomUUID();
}

const PAUSED_ON = (ticket: string, operation: string, priceUsd: number) => ({
  status: "waiting",
  approval: { ticket, operation, priceUsd, approveUrl: `https://gateway.test/approve/${ticket}` },
  message: `${operation} costs ${priceUsd} USD and waits for the owner's passkey. Call resume with this execution to wait for the owner's decision.`,
});

beforeEach(async () => {
  await fake.reset();
});

describe("the MCP endpoint", () => {
  it("initializes and lists run, resume, and budget", async () => {
    const init = await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
    expect(await init.json()).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "tools", version: "1.0.0" }, instructions: INSTRUCTIONS },
    });
    const note = await post({ jsonrpc: "2.0", method: "notifications/initialized" });
    expect(note.status).toBe(202);
    expect(await note.text()).toBe("");
    const listed = (await (await post({ jsonrpc: "2.0", id: 2, method: "tools/list" })).json()) as {
      result: { tools: Array<{ name: string; description: string; inputSchema: unknown }> };
    };
    expect(listed.result.tools.map((t) => t.name)).toEqual(["run", "resume", "budget"]);
    expect(listed.result.tools[0].description).toContain("Gmail");
    expect(listed.result.tools[0].description).not.toMatch(/Google Search Console|DataForSEO|Google Ads/);
    expect(listed.result.tools[0].inputSchema).toMatchObject({ type: "object", required: ["code"], additionalProperties: false });
  });

  it("answers only POST on /mcp, and a parse error for a body that is not JSON", async () => {
    expect((await exports.default.fetch(new Request("https://tools.test/other", { method: "POST" }))).status).toBe(404);
    const get = await exports.default.fetch(new Request("https://tools.test/mcp", { headers: { authorization: "Bearer bot-laptop" } }));
    expect(get.status).toBe(405);
    expect(get.headers.get("allow")).toBe("POST");
    const bad = await post("{not json");
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "The body is not JSON." } });
  });
});

describe("auth", () => {
  it("refuses a request with no token or an unknown token, before any session is touched", async () => {
    for (const token of [null, "bot-revoked"]) {
      const response = await post({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { token });
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "unauthorized" });
    }
    expect((await fake.snapshot()).calls).toEqual([]);
  });

  it("gives each X-Session its own ToolSession, and the machine's interactive sessions a shared one", async () => {
    const a = newSession();
    const b = newSession();
    const paused = await tool("run", { code: "async () => await dataforseo.keywordIdeas({ keywords: ['a'] })", wait_s: 0 }, { session: a });
    const execution = paused.out.execution as string;
    for (const other of [{ session: b }, {}, { session: a, token: "bot-sprite" }]) {
      expect((await tool("resume", { execution, wait_s: 0 }, other)).out).toEqual({
        status: "failed",
        execution,
        error: `No execution ${execution} in this session.`,
        logs: [],
      });
    }
    expect((await tool("resume", { execution, wait_s: 0 }, { session: a })).out).toMatchObject(PAUSED_ON("t_1", "keyword-ideas", 0.01));
    await tool("run", { code: "async () => await dataforseo.userData()" });
    await tool("run", { code: "async () => await dataforseo.userData()" }, { token: "bot-sprite", session: b });
    expect((await fake.snapshot()).calls.map((c) => [c.operation, c.onBehalf, c.caller])).toEqual([
      ["keyword-ideas", { account: "owner", machine: "laptop", credential: LAPTOP, session: a, agent: null, runToken: null }, "tools"],
      ["user-data", { account: "owner", machine: "laptop", credential: LAPTOP, session: null, agent: null, runToken: null }, "tools"],
      ["user-data", { account: "owner", machine: "sprite", credential: SPRITE, session: b, agent: null, runToken: null }, "tools"],
    ]);
  });

  it("refuses a ToolSession to any caller but the one it was first bound to", async () => {
    const stub = await getAgentByName(env.SESSIONS, "owner:bound-check:c1");
    const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
    expect(await stub.answerMcp(ping, { owner: "owner", machine: "bound-check", credential: "c1", session: null })).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
    for (const other of [{ machine: "other", credential: "c1" }, { machine: "bound-check", credential: "c2" }]) {
      expect(await stub.answerMcp(ping, { owner: "owner", ...other, session: null })).toEqual({
        jsonrpc: "2.0",
        id: 1,
        error: { code: -32003, message: "This tool session belongs to another caller." },
      });
    }
  });

  it("spends nothing once the machine's bot token is revoked, though caller() still admits it from its cache", async () => {
    await tool("budget", { cap_usd: 5, basis: "keyword research" });
    await fake.settle("g_1", "active");
    expect((await tool("run", { code: "async () => (await dataforseo.serp({ keyword: 'a' })).n" })).out).toMatchObject({ status: "completed", result: 1 });
    await fake.revoke("laptop");

    const spent = await tool("run", { code: "async () => (await dataforseo.serp({ keyword: 'b' })).n" });
    expect(spent.out).toMatchObject({ status: "failed", error: "Code execution failed: The bot token this call came with is revoked; nothing ran." });
    const asked = await tool("budget", { cap_usd: 5, basis: "more" });
    expect([asked.isError, asked.text]).toEqual([true, "unauthorized: the bot token this grant was asked with is revoked"]);
    const state = await fake.snapshot();
    expect(state.calls.map((c) => [c.operation, c.onBehalf.runToken, c.outcome])).toEqual([
      ["serp", "run_1", "done"],
      ["serp", "run_1", "refused"],
    ]);
    expect(state.ran).toEqual({ serp: 1 });
  });

  it("gives a token reissued under the machine's name its own ToolSession, with none of the revoked one's executions or grant", async () => {
    await tool("budget", { cap_usd: 5, basis: "keyword research" });
    const paused = await tool("run", { code: "async () => await dataforseo.keywordIdeas({ keywords: ['a'] })", wait_s: 0 });
    const execution = paused.out.execution as string;
    await fake.revoke("laptop");
    await fake.issue("bot-laptop-2", "laptop");

    const heir = { token: "bot-laptop-2" };
    expect((await tool("resume", { execution, wait_s: 0 }, heir)).out).toEqual({ status: "failed", execution, error: `No execution ${execution} in this session.`, logs: [] });
    expect((await tool("run", { code: "async () => await dataforseo.serp({ keyword: 'a' })", wait_s: 0 }, heir)).out).toMatchObject(PAUSED_ON("t_2", "serp", 0.002));
    const state = await fake.snapshot();
    expect(state.calls.map((c) => [c.operation, c.onBehalf, c.outcome])).toEqual([
      ["keyword-ideas", { account: "owner", machine: "laptop", credential: LAPTOP, session: null, agent: null, runToken: "run_1" }, "held"],
      ["serp", { account: "owner", machine: "laptop", credential: LAPTOP_REISSUED, session: null, agent: null, runToken: null }, "held"],
    ]);
    expect(state.tickets.map((t) => [t.id, t.status])).toEqual([
      ["t_1", "expired"],
      ["t_2", "pending"],
    ]);
  });
});

describe("run", () => {
  it("discovers and chains Gateway reads in one program without relaying intermediate data", async () => {
    const code = `async () => {
      const { results } = await codemode.search("google");
      const sites = await google.gscSites();
      const balance = await dataforseo.userData();
      return { found: results.some(item => item.path === "google.gscSites"), count: sites.n + balance.n };
    }`;
    const ran = await tool("run", { code }, { session: newSession() });
    expect(ran.out).toMatchObject({ status: "completed", logs: [], result: { found: true, count: 2 } });
    expect(ran.text).not.toContain("operation");
    expect((await fake.snapshot()).ran).toEqual({ "gsc-sites": 1, "user-data": 1 });
  });

  it("completes a free call in one pass and one gateway decision", async () => {
    const session = newSession();
    const ran = await tool("run", { code: "async () => { console.log('hi'); return [await dataforseo.userData(), await google.gscSites()]; }" }, { session });
    expect(ran.isError).toBe(false);
    expect(ran.out).toMatchObject({
      status: "completed",
      result: [
        { operation: "user-data", task: {}, n: 1 },
        { operation: "gsc-sites", task: {}, n: 1 },
      ],
      logs: ["hi"],
    });
    expect(ran.text).toBe(JSON.stringify(ran.out));
    expect((await fake.snapshot()).ran).toEqual({ "user-data": 1, "gsc-sites": 1 });
  });

  it("counts a program as itself however often it runs, in the isolate that it shares with nobody else", async () => {
    const [program, other] = ["async () => (globalThis.runs = (globalThis.runs ?? 0) + 1)", "async () => 'other'"];
    const run = async (code: string, token: string) => (await tool("run", { code }, { token, session: newSession() })).out.result;
    expect([await run(program, "bot-laptop"), await run(program, "bot-laptop"), await run(program, "bot-sprite")]).toEqual([1, 2, 1]);
    expect(await run(other, "bot-laptop")).toBe("other");
    const { programs } = await fake.snapshot();
    expect(programs.map((p) => p.machine)).toEqual(["laptop", "laptop", "sprite", "laptop"]);
    const [first, again, sprite, second] = programs.map((p) => p.program);
    expect(again).toBe(first);
    expect(new Set([first, sprite, second]).size).toBe(3);
  });

  it("runs nothing once its account has no time left, and says why", async () => {
    await fake.useUpTime("This month's 15 compute hours on Free are used up.");
    const ran = await tool("run", { code: "async () => dataforseo.userData()" }, { session: newSession() });
    expect(ran).toMatchObject({ isError: true, out: { status: "failed", error: "This month's 15 compute hours on Free are used up.", logs: [] } });
    expect((await fake.snapshot()).ran).toEqual({});
  });

  it("pauses a paid call, and replays it after approval without re-running the calls before it", async () => {
    const session = newSession();
    const code = `async () => {
      const a = await dataforseo.userData();
      const g = await google.gscSites();
      const k = await dataforseo.keywordIdeas({ keywords: ["x"] });
      return { a: a.n, g: g.n, k: k.n };
    }`;
    const paused = await tool("run", { code, wait_s: 0 }, { session });
    expect(paused.isError).toBe(false);
    expect(paused.out).toMatchObject(PAUSED_ON("t_1", "keyword-ideas", 0.01));
    expect((await fake.snapshot()).ran).toEqual({ "user-data": 1, "gsc-sites": 1 });

    const still = await tool("resume", { execution: paused.out.execution, wait_s: 0 }, { session });
    expect(still.out).toMatchObject(PAUSED_ON("t_1", "keyword-ideas", 0.01));

    await fake.settle("t_1", "approved");
    const finished = await tool("resume", { execution: paused.out.execution, wait_s: 0 }, { session });
    expect(finished.out).toEqual({ status: "completed", execution: paused.out.execution, result: { a: 1, g: 1, k: 1 }, logs: [] });
    const state = await fake.snapshot();
    expect(state.ran).toEqual({ "user-data": 1, "gsc-sites": 1, "keyword-ideas": 1 });
    expect(state.calls.map((c) => [c.operation, c.redeem, c.outcome])).toEqual([
      ["user-data", null, "done"],
      ["gsc-sites", null, "done"],
      ["keyword-ideas", null, "held"],
      ["keyword-ideas", "t_1", "done"],
    ]);
    expect(state.tickets.map((t) => [t.id, t.status])).toEqual([["t_1", "used"]]);

    const again = await tool("resume", { execution: paused.out.execution, wait_s: 0 }, { session });
    expect(again.out).toEqual(finished.out);
    expect((await fake.snapshot()).calls).toHaveLength(4);
  });

  it("runs an approved call once when two resumes race", async () => {
    const session = newSession();
    const paused = await tool("run", { code: "async () => (await dataforseo.serp({ keyword: 'k' })).n", wait_s: 0 }, { session });
    await fake.settle("t_1", "approved");
    const [one, two] = await Promise.all([
      tool("resume", { execution: paused.out.execution, wait_s: 5 }, { session }),
      tool("resume", { execution: paused.out.execution, wait_s: 5 }, { session }),
    ]);
    expect(one.out).toMatchObject({ status: "completed", result: 1 });
    expect(two.out).toMatchObject({ status: "completed", result: 1 });
    expect((await fake.snapshot()).ran).toEqual({ serp: 1 });
  });

  it("waits within wait_s for a decision the owner makes meanwhile", async () => {
    const session = newSession();
    const running = tool("run", { code: "async () => (await dataforseo.serp({ keyword: 'k' })).task", wait_s: 10 }, { session });
    await expect.poll(async () => (await fake.snapshot()).lastPendingDecision, { timeout: 3000 }).toBe("t_1");
    expect(await fake.settle("t_1", "approved")).toBe(true);
    expect((await running).out).toMatchObject({ status: "completed", result: { keyword: "k" } });
  });

  it("ends the run as denied when the owner denies, and a repeat of the request fails inside the sandbox", async () => {
    const session = newSession();
    const paused = await tool("run", { code: "async () => await dataforseo.keywordIdeas({ keywords: ['x'] })", wait_s: 0 }, { session });
    await fake.settle("t_1", "denied");
    const denied = await tool("resume", { execution: paused.out.execution, wait_s: 0 }, { session });
    expect(denied.isError).toBe(true);
    expect(denied.out).toEqual({
      status: "denied",
      execution: paused.out.execution,
      ticket: "t_1",
      message: "keyword-ideas was not approved (denied); the run ended there.",
    });
    expect(await tool("resume", { execution: paused.out.execution, wait_s: 0 }, { session })).toMatchObject({
      out: { status: "denied", ticket: "t_1", message: "keyword-ideas was not approved; the run ended there." },
    });

    const repeat = await tool(
      "run",
      { code: "async () => { try { await dataforseo.keywordIdeas({ keywords: ['x'] }); } catch (e) { return e.message; } }" },
      { session },
    );
    expect(repeat.out).toMatchObject({ status: "completed", result: "The owner denied keyword-ideas." });
    expect((await fake.snapshot()).ran).toEqual({});
  });

  it("ends the run when the ticket expires before the owner decides", async () => {
    const session = newSession();
    const paused = await tool("run", { code: "async () => await dataforseo.serp({ keyword: 'late' })", wait_s: 0 }, { session });
    await fake.settle("t_1", "expired");
    expect((await tool("resume", { execution: paused.out.execution, wait_s: 0 }, { session })).out).toMatchObject({
      status: "denied",
      ticket: "t_1",
      message: "serp was not approved (expired); the run ended there.",
    });
  });

  it("never sends an uncertain call again when the run replays after an approval", async () => {
    const session = newSession();
    const code = `async () => {
      let note = null;
      try { await dataforseo.searchIntent({ keywords: ["x"] }); } catch (e) { note = e.message; }
      const k = await dataforseo.keywordIdeas({ keywords: ["y"] });
      return { note, k: k.n };
    }`;
    const paused = await tool("run", { code, wait_s: 0 }, { session });
    expect(paused.out).toMatchObject(PAUSED_ON("t_1", "keyword-ideas", 0.01));
    await fake.settle("t_1", "approved");
    const finished = await tool("resume", { execution: paused.out.execution, wait_s: 0 }, { session });
    expect(finished.out).toMatchObject({ status: "completed", result: { note: "The provider may have run search-intent; do not repeat it unchecked.", k: 1 } });
    expect((await fake.snapshot()).ran).toEqual({ "search-intent": 1, "keyword-ideas": 1 });
  });

  it("asks for each paid call under Promise.all in program order, one approval after another", async () => {
    const session = newSession();
    const code = `async () => {
      const [a, b, f] = await Promise.all([
        dataforseo.keywordIdeas({ keywords: ["a"] }),
        dataforseo.serp({ keyword: "b" }),
        dataforseo.userData(),
      ]);
      return [a.task, b.task, f.n];
    }`;
    const first = await tool("run", { code, wait_s: 0 }, { session });
    expect(first.out).toMatchObject(PAUSED_ON("t_1", "keyword-ideas", 0.01));
    await fake.settle("t_1", "approved");
    const second = await tool("resume", { execution: first.out.execution, wait_s: 0 }, { session });
    expect(second.out).toMatchObject({ execution: first.out.execution, ...PAUSED_ON("t_2", "serp", 0.002) });
    await fake.settle("t_2", "approved");
    const done = await tool("resume", { execution: first.out.execution, wait_s: 0 }, { session });
    expect(done.out).toMatchObject({ status: "completed", result: [{ keywords: ["a"] }, { keyword: "b" }, 1] });
    const state = await fake.snapshot();
    expect(state.ran).toEqual({ "keyword-ideas": 1, serp: 1, "user-data": 1 });
    expect(state.tickets.map((t) => [t.id, t.operation, t.status])).toEqual([
      ["t_1", "keyword-ideas", "used"],
      ["t_2", "serp", "used"],
    ]);
  });

  it("fails inside the sandbox on refused parameters, with the gateway's problems", async () => {
    const ran = await tool("run", { code: "async () => await dataforseo.keywordIdeas({})" }, { session: newSession() });
    expect(ran.isError).toBe(true);
    expect(ran.out).toMatchObject({ status: "failed", error: "Code execution failed: Bad parameters for keyword-ideas: keywords: a list of 1 to 200 keywords", logs: [] });
  });

  it("stores a result past the inline limit and reads it back in slices", async () => {
    const code = `async () => {
      const r = await dataforseo.rankedKeywords({ chars: 950000 });
      const head = await results.read({ ref: r.ref, from: 0, to: 5 });
      const tail = await results.read({ ref: r.ref, from: r.chars - 3, to: r.chars + 10 });
      return { chars: r.chars, preview: r.preview.length, head, tail };
    }`;
    const ran = await tool("run", { code }, { session: newSession() });
    expect(ran.out).toMatchObject({ status: "completed", result: { chars: 950002, preview: 1000, head: '"kkkk', tail: 'kk"' } });
    const inline = await tool("run", { code: "async () => (await dataforseo.rankedKeywords({ chars: 899998 })).length" }, { session: newSession() });
    expect(inline.out).toMatchObject({ status: "completed", result: 899998 });
  });

  it("cuts a final result past RESULT_LIMIT with a note", async () => {
    const ran = await tool("run", { code: "async () => 'x'.repeat(60000)" }, { session: newSession() });
    expect(ran.out.result).toBe(`"${"x".repeat(RESULT_LIMIT - 1)}\n[cut: the result was 60002 characters; return less from the run]`);
  });

  it("keeps logs up to RESULT_LIMIT characters and counts the lines it drops", async () => {
    const ran = await tool("run", { code: "async () => { for (let i = 0; i < 60; i++) console.log(String(i).padEnd(1000, '.')); }" }, { session: newSession() });
    const logs = ran.out.logs as string[];
    expect(logs).toHaveLength(51);
    expect(logs[49]).toBe("49".padEnd(1000, "."));
    expect(logs[50]).toBe("[cut: 10 more log lines]");
  });

  it("never waits as long as Claude Code waits for a tool call (60 s), so a waiting answer always reaches the model", async () => {
    const listed = (await (await post({ jsonrpc: "2.0", id: 2, method: "tools/list" })).json()) as {
      result: { tools: Array<{ name: string; inputSchema: { properties: { wait_s?: { maximum?: number } } } }> };
    };
    expect(listed.result.tools.map((t) => [t.name, t.inputSchema.properties.wait_s?.maximum])).toEqual([["run", 45], ["resume", 45], ["budget", undefined]]);
    const session = newSession();
    const tooLong = await tool("resume", { execution: "exec_x", wait_s: 46 }, { session });
    expect([tooLong.isError, tooLong.text.includes("wait_s")]).toEqual([true, true]);
    expect((await tool("resume", { execution: "exec_x", wait_s: 45 }, { session })).out).toEqual({
      status: "failed",
      execution: "exec_x",
      error: "No execution exec_x in this session.",
      logs: [],
    });
  });

  it("answers bad arguments as a tool error", async () => {
    const ran = await tool("run", { wait_s: 500 }, { session: newSession() });
    expect(ran.isError).toBe(true);
    expect(ran.text).toContain("code");
    expect(ran.text).toContain("wait_s");
  });

  it("sweeps stale pauses on a schedule while any execution is paused, and stops when none is", async () => {
    const session = newSession();
    const paused = await tool("run", { code: "async () => await dataforseo.serp({ keyword: 's' })", wait_s: 0 }, { session });
    const stub = await getAgentByName(env.SESSIONS, `owner:laptop:${LAPTOP}:${session}`);
    const sweeps = () => runInDurableObject(stub, async (agent: ToolSession) => (await agent.listSchedules()).filter((s) => s.callback === "sweepPaused").length);
    expect(await sweeps()).toBe(1);
    await runInDurableObject(stub, (agent: ToolSession) => agent.sweepPaused());
    expect(await sweeps()).toBe(1);
    await fake.settle("t_1", "denied");
    await tool("resume", { execution: paused.out.execution, wait_s: 0 }, { session });
    await runInDurableObject(stub, (agent: ToolSession) => agent.sweepPaused());
    expect(await sweeps()).toBe(0);
  });
});

describe("budget", () => {
  it("asks the gateway for a grant and spends under its run token once the owner allows it", async () => {
    const session = newSession();
    const asked = await tool("budget", { cap_usd: 5, basis: "keyword research" }, { session });
    expect(asked.isError).toBe(false);
    expect(asked.out).toEqual({
      grant: "g_1",
      status: "pending",
      approveUrl: "https://gateway.test/approve/g_1?cap=5",
      message: "The owner allows it with a passkey; until then paid calls ask one by one.",
    });
    const before = await tool("run", { code: "async () => (await dataforseo.serp({ keyword: 'a' })).n", wait_s: 0 }, { session });
    expect(before.out).toMatchObject(PAUSED_ON("t_1", "serp", 0.002));

    await fake.settle("g_1", "active");
    const covered = await tool("run", { code: "async () => (await dataforseo.serp({ keyword: 'b' })).n", wait_s: 0 }, { session });
    expect(covered.out).toMatchObject({ status: "completed", result: 1 });
    const state = await fake.snapshot();
    expect(state.calls.map((c) => [c.operation, c.onBehalf.runToken, c.outcome])).toEqual([
      ["serp", "run_1", "held"],
      ["serp", "run_1", "done"],
    ]);
    expect(state.grants.map((g) => [g.id, g.machine])).toEqual([["g_1", "laptop"]]);
  });

  it("refuses a cap that is not positive", async () => {
    const asked = await tool("budget", { cap_usd: 0, basis: "x" }, { session: newSession() });
    expect(asked.isError).toBe(true);
    expect((await fake.snapshot()).grants).toEqual([]);
  });
});
