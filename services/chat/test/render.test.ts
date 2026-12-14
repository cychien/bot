// Every message the bot can send, as a string, and the Bot API at the boundary.
import { describe, expect, it } from "vitest";
import { type Project, type Session, type Shown, type Turn, NOTHING_SHOWN } from "../src/model";
import {
  approvalCard,
  decidedCard,
  dollars,
  duration,
  finishedLine,
  paintSteps,
  painted,
  replyMessages,
  scheduleList,
  statusLine,
  statusReport,
  tokens,
  usageReport,
  view,
  waitingLine,
} from "../src/render";
import { Telegram, parseUpdate, verifySecret, webhookAnswer } from "../src/telegram";

const TPE = "Asia/Taipei";
const T0 = Date.UTC(2026, 11, 7, 1, 0);
const session: Session = { id: "3f2a9c00-0000-4000-8000-000000000000", project: "brew-site", createdAt: 0, lastTurnAt: 0, fresh: false };
const project: Project = { name: "brew-site", chat: 1001, topic: 70, sprite: "brew-site", current: null, lastActivityAt: null, label: null, job: null, state: null };

function turn(over: Partial<Turn>): Turn {
  return {
    id: "tg:1:1",
    session: session.id,
    project: "brew-site",
    text: "hi",
    message: 10,
    state: "started",
    outcome: null,
    reply: null,
    usage: null,
    queuedAt: T0,
    startedAt: T0 + 1000,
    finishedAt: null,
    shown: NOTHING_SHOWN,
    steps: [],
    ...over,
  };
}

describe("numbers", () => {
  it("durations, token counts, and dollars", () => {
    expect([0, 59_499, 59_500, 60_000, 3_659_000, 3_660_000].map(duration)).toEqual(["0s", "59s", "1m00s", "1m00s", "1h00m", "1h01m"]);
    expect([999, 1000, 12_345, 999_999, 1_250_000].map(tokens)).toEqual(["999", "1.0k", "12.3k", "1000.0k", "1.3M"]);
    expect([0, 0.0042, 0.01, 1.234].map(dollars)).toEqual(["$0.00", "$0.0042", "$0.01", "$1.23"]);
  });
});

describe("a turn in the chat", () => {
  it("nothing before it starts; a status and a draft while it runs; the final line and the reply when done", () => {
    expect(view(turn({ state: "accepted" }), session, TPE)).toEqual({ reaction: null, pages: [], draft: null });
    const running = turn({ steps: [{ kind: "text", text: "Reading <the> logs" }, { kind: "tool", name: "Bash", summary: "git status" }, { kind: "tool", name: "tools.run", summary: "" }] });
    expect(view(running, session, TPE)).toEqual({
      reaction: null,
      pages: ["⚙️ Working · 3f2a\n• 💬 Reading &lt;the&gt; logs\n• Bash git status\n• tools.run"],
      draft: "Reading <the> logs",
    });
    const done = turn({ state: "finished", outcome: { kind: "done" }, reply: "All **set**.", finishedAt: T0 + 13_000 });
    expect(view(done, session, TPE)).toEqual({ reaction: "✅", pages: ["✅ Done · 3f2a · 12s", "All <b>set</b>."], draft: null });
    expect(view({ ...done, message: null, outcome: { kind: "stopped" } }, session, TPE).reaction).toBeNull();
    expect(view({ ...done, outcome: { kind: "stopped" } }, session, TPE).reaction).toBe("⚠️");
  });

  it("the status message holds no clock, and long text steps are cut", () => {
    expect(statusLine(turn({ steps: [{ kind: "text", text: `${"a".repeat(130)}\n\nb` }] }), session)).toBe(`⚙️ Working · 3f2a\n• 💬 ${"a".repeat(119)}…`);
  });

  it("every outcome's final line", () => {
    const f = (outcome: Turn["outcome"], usage: Turn["usage"] = null) => finishedLine(turn({ state: "finished", outcome, usage, finishedAt: T0 + 73_000 }), session, TPE);
    expect(f({ kind: "done" }, { apiEquivalentUsd: 0.42, inputTokens: 1200, outputTokens: 2100, cacheReadTokens: 10_000, cacheCreationTokens: 100, durationMs: 1 })).toBe(
      "✅ Done · 3f2a · 1m12s · $0.42 · 11.3k in · 2.1k out",
    );
    expect(f({ kind: "error", message: "a <b>" })).toBe("⚠️ Error · 3f2a · 1m12s\na &lt;b&gt;");
    expect(f({ kind: "stopped" })).toBe("⏹ Stopped · 3f2a · 1m12s");
    expect(f({ kind: "interrupted" })).toBe("⚠️ Interrupted · 3f2a: the box restarted mid-turn, and the turn was not run again.");
    expect(f({ kind: "in-terminal" })).toBe(
      "🖥 In use in a terminal · 3f2a: this session is open in a terminal on brew-site's Sprite. Close it there, or /new for a fresh session.",
    );
    expect(f({ kind: "limited", until: T0 + 5 * 3600_000 })).toBe("⏳ Usage limit · 3f2a · resets Dec 7 14:00");
    expect(f({ kind: "limited", until: null })).toBe("⏳ Usage limit · 3f2a");
  });

  it("paint steps: missing pages posted in order, changed ones edited, then the draft, then the reaction; none when equal", () => {
    const want = { reaction: "✅" as const, pages: ["s2", "r1", "r2"], draft: null };
    const shown = { reaction: "👀", pages: [{ message: 5, html: "s1" }], draft: "d" };
    expect(paintSteps(want, shown)).toEqual([
      { act: "post", page: 1, html: "r1" },
      { act: "post", page: 2, html: "r2" },
      { act: "edit", page: 0, message: 5, html: "s2" },
      { act: "react", emoji: "✅" },
    ]);
    expect(paintSteps({ reaction: null, pages: ["s1"], draft: "d2" }, shown)).toEqual([{ act: "draft", text: "d2" }]);
    expect(paintSteps({ reaction: null, pages: ["s1"], draft: "d" }, shown)).toEqual([]);
    let s: Shown = shown;
    for (const [step, posted] of [[{ act: "post", page: 1, html: "r1" }, 6], [{ act: "edit", page: 0, message: 5, html: "s2" }, null], [{ act: "react", emoji: "✅" }, null], [{ act: "draft", text: "d2" }, null]] as const) {
      s = painted(s, step, posted);
    }
    expect(s).toEqual({ reaction: "✅", pages: [{ message: 5, html: "s2" }, { message: 6, html: "r1" }], draft: "d2" });
    expect(painted(shown, { act: "post", page: 1, html: "x" }, null)).toBe(shown);
  });
});

describe("replies as Telegram HTML", () => {
  it("escapes, and keeps bold, code, links, headings, and fences", () => {
    expect(replyMessages("# Plan\n\nUse `a<b>` and **bold** & [docs](https://x.dev/a?b=1).\n\n```ts\nif (a < b) {}\n```\n\nok")).toEqual([
      '<b>Plan</b>\n\nUse <code>a&lt;b&gt;</code> and <b>bold</b> &amp; <a href="https://x.dev/a?b=1">docs</a>.\n\n<pre><code class="language-ts">if (a &lt; b) {}</code></pre>\n\nok',
    ]);
    expect(replyMessages("```\nunclosed **x**")).toEqual(["<pre><code>unclosed **x**</code></pre>"]);
    expect(replyMessages("[js](javascript:alert(1))")).toEqual(["[js](javascript:alert(1))"]);
    expect(replyMessages("")).toEqual([]);
    expect(replyMessages("\n\n")).toEqual([]);
  });

  it("splits at paragraphs, then lines, then characters, never over the limit and never inside a tag", () => {
    expect(replyMessages("aaaa\n\nbbbb\n\ncccc", 10)).toEqual(["aaaa\n\nbbbb", "cccc"]);
    expect(replyMessages("```\n111\n222\n333\n```", 31)).toEqual(["<pre><code>111\n222</code></pre>", "<pre><code>333</code></pre>"]);
    const pages = replyMessages("x".repeat(25), 10);
    expect(pages).toEqual(["xxxxxxxxxx", "xxxxxxxxxx", "xxxxx"]);
    const amp = replyMessages("&".repeat(12), 10);
    expect(amp).toEqual(["&amp;&amp;", "&amp;&amp;", "&amp;&amp;", "&amp;&amp;", "&amp;&amp;", "&amp;&amp;"]);
    for (const page of replyMessages(`${"word ".repeat(2000)}\n\n${"```\n" + "line\n".repeat(1000) + "```"}`)) expect(page.length).toBeLessThanOrEqual(4096);
  });
});

describe("cards and reports", () => {
  it("approval cards for a ticket and a grant, and the decision under them", () => {
    expect(approvalCard({ kind: "ticket", ticket: "t", machine: "brew-site", session: null, operation: "dfs.kw", priceUsd: 0.005, detail: "", approveUrl: "https://gw/t" })).toEqual({
      html: "💳 <b>Approve a paid call?</b>\n<code>dfs.kw</code> · $0.0050\nfrom brew-site",
      button: { text: "Approve with passkey", url: "https://gw/t" },
    });
    const grant = approvalCard({ kind: "grant", grant: "g", machine: "seo", session: "s", label: "Weekly <SEO>", capUsd: 5, commands: 0, approveUrl: "https://gw/g" });
    expect(grant).toEqual({ html: "💳 <b>Allow a run budget?</b>\nWeekly &lt;SEO&gt; · up to $5.00\nfrom seo", button: { text: "Allow with passkey", url: "https://gw/g" } });
    const card = (capUsd: number, commands: number) => approvalCard({ kind: "grant", grant: "g", machine: "seo", session: null, label: "Deploy", capUsd, commands, approveUrl: "u" }).html;
    expect([card(0, 1), card(0, 2), card(2.5, 1)]).toEqual([
      "💳 <b>Allow a run budget?</b>\nDeploy · 1 command\nfrom seo",
      "💳 <b>Allow a run budget?</b>\nDeploy · 2 commands\nfrom seo",
      "💳 <b>Allow a run budget?</b>\nDeploy · up to $2.50 and 1 command\nfrom seo",
    ]);
    expect(["approved", "active", "denied", "ended"].map((status) => decidedCard({ kind: "decided", id: "g", status: status as "approved", session: null }, "card"))).toEqual([
      "card\n\n✅ Approved",
      "card\n\n✅ Allowed",
      "card\n\n⛔ Denied",
      "card\n\n⏹ Ended",
    ]);
  });

  it("waiting lines, usage with no open grant, status with no session or idle, and empty schedule lists", () => {
    expect(waitingLine(project, "limited", null, TPE)).toBe("⏳ The usage limit lasts until later; this runs then.");
    expect(waitingLine(project, "unreachable", null, TPE)).toBe("📴 brew-site's Sprite did not answer its doorbell; its work waits until its box connects.");
    const usage = { model: { apiEquivalentUsd: 0, inputTokens: 0, outputTokens: 0, requests: 0, sessions: 0 }, calls: { total: 0, failed: 0, uncertain: 0, byOperation: [] } };
    expect(usageReport(usage, { spentUsd: 0, byVia: { grant: 0, ticket: 0 }, grants: [] })).toBe(
      "<b>Today</b>\nModel: $0.00 API-equivalent · 0 requests · 0 sessions · 0 in · 0 out\nCalls: 0 (0 failed, 0 uncertain)\nCharged: $0.00 (grants $0.00, tickets $0.00)",
    );
    expect(statusReport([], null, null, TPE, T0)).toBe("No projects yet. A project's topic appears here when its Sprite's box first connects.\nThis topic: no session; the next message starts one.");
    const projects = [{ project: { ...project, topic: null }, connected: false }, { project: { ...project, name: "seo", lastActivityAt: T0 }, connected: false }];
    expect(statusReport(projects, session, null, TPE, T0)).toBe(
      "<b>Projects</b>\n• brew-site: opening its topic\n• seo: asleep · last active Dec 7 09:00\nThis topic: session 3f2a, idle.",
    );
    expect(statusReport(projects, session, turn({ state: "sent", startedAt: null }), TPE, T0 + 5000)).toMatch(/waiting to start for 5s\.$/);
    expect(scheduleList([], TPE)).toBe("No schedules. In a project's topic: /cron add <minute> <hour> <day> <month> <weekday> <prompt>.");
    expect(scheduleList([{ schedule: { id: "a", cron: "0 0 30 2 *", text: "never", project: "p", lastFiredAt: null, createdAt: 0 }, next: Infinity }], TPE)).toBe(
      "<b>Schedules</b>\n• <code>a</code> 0 0 30 2 * in p · next never\n  never",
    );
  });
});

describe("Telegram at the boundary", () => {
  const owner = 1001;
  const msg = (over: Record<string, unknown>) => ({ update_id: 7, message: { message_id: 3, date: 100, chat: { id: owner, type: "private" }, from: { id: owner, is_bot: false }, text: "hi", ...over } });

  it("the secret header, compared whole", async () => {
    const req = (secret?: string) => new Request("https://x", { headers: secret === undefined ? {} : { "x-telegram-bot-api-secret-token": secret } });
    expect(await verifySecret(req("s3cret"), "s3cret")).toBe(true);
    expect(await verifySecret(req("s3cre"), "s3cret")).toBe(false);
    expect(await verifySecret(req(), "s3cret")).toBe(false);
  });

  it("only the owner's text (or caption) becomes an Inbound", () => {
    expect(parseUpdate(msg({ message_thread_id: 70, reply_to_message: { message_id: 2 } }), owner)).toEqual({ update: 7, chat: owner, topic: 70, message: 3, text: "hi", replyTo: 2, at: 100_000 });
    expect(parseUpdate(msg({ text: undefined, caption: "photo note" }), owner)?.text).toBe("photo note");
    expect(parseUpdate(msg({ from: { id: 2, is_bot: false } }), owner)).toBeNull();
    expect(parseUpdate(msg({ from: undefined }), owner)).toBeNull();
    expect(parseUpdate(msg({ text: undefined }), owner)).toBeNull();
    expect(parseUpdate(msg({ text: "  " }), owner)).toBeNull();
    expect(parseUpdate({ update_id: 8, edited_message: {} }, owner)).toBeNull();
    expect(parseUpdate(null, owner)).toBeNull();
  });

  it("the acknowledgement rides in the webhook's answer", async () => {
    expect(await webhookAnswer(1, 2, "⏳").json()).toEqual({ method: "setMessageReaction", chat_id: 1, message_id: 2, reaction: [{ type: "emoji", emoji: "⏳" }] });
  });

  it("answers are values: ok, a 429 with retry_after, a refusal for good, a network failure, a timeout, and not-modified as done", async () => {
    const answers: (Response | Error)[] = [];
    const seen: { url: string; body: unknown }[] = [];
    const tg = new Telegram("tok", async (input, init) => {
      seen.push({ url: String(input), body: JSON.parse(String(init?.body)) });
      const next = answers.shift()!;
      if (next instanceof Error) throw next;
      return next;
    });
    answers.push(Response.json({ ok: true, result: { message_id: 9 } }));
    expect(await tg.send(1, 0, "x", { buttons: [{ text: "Go", url: "https://g" }] })).toEqual({ ok: true, result: 9 });
    expect(seen[0]).toEqual({
      url: "https://api.telegram.org/bottok/sendMessage",
      body: { chat_id: 1, text: "x", parse_mode: "HTML", link_preview_options: { is_disabled: true }, reply_markup: { inline_keyboard: [[{ text: "Go", url: "https://g" }]] } },
    });
    answers.push(Response.json({ ok: false, description: "Too Many Requests", parameters: { retry_after: 16 } }, { status: 429 }));
    expect(await tg.draft(1, 70, 5, "d")).toEqual({ ok: false, retryAfterS: 16, permanent: false, description: "sendMessageDraft: Too Many Requests" });
    expect(seen[1]!.body).toEqual({ chat_id: 1, message_thread_id: 70, draft_id: 5, text: "d" });
    answers.push(Response.json({ ok: false, description: "Bad Request: message to edit not found" }, { status: 400 }));
    expect(await tg.edit(1, 9, "y")).toEqual({ ok: false, retryAfterS: null, permanent: true, description: "editMessageText: Bad Request: message to edit not found" });
    answers.push(Response.json({ ok: false, description: "Bad Request: message is not modified" }, { status: 400 }));
    expect(await tg.edit(1, 9, "y", [])).toEqual({ ok: true, result: true });
    expect(seen[3]!.body).toMatchObject({ reply_markup: { inline_keyboard: [] } });
    answers.push(new Error("connection reset"));
    expect(await tg.typing(1, 70)).toEqual({ ok: false, retryAfterS: null, permanent: false, description: "sendChatAction: connection reset" });
    answers.push(new Response("bad gateway", { status: 502 }));
    expect(await tg.createTopic(1, "p")).toEqual({ ok: false, retryAfterS: null, permanent: false, description: "createForumTopic: HTTP 502" });
    const slow = new Telegram("tok", (_, init) => new Promise((_, reject) => init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason))), "https://api.telegram.org", 20);
    expect(await slow.send(1, 0, "x")).toEqual({ ok: false, retryAfterS: null, permanent: false, description: "sendMessage: The operation was aborted due to timeout" });
    const local = new Telegram("tok", async (input) => {
      seen.push({ url: String(input), body: null });
      return Response.json({ ok: true, result: true });
    }, "http://127.0.0.1:8791");
    await local.react(1, 2, "✅");
    expect(seen.at(-1)!.url).toBe("http://127.0.0.1:8791/bottok/setMessageReaction");
  });
});
