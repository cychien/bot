// What the owner reads, as pure functions from domain values to Telegram HTML. No I/O, so every message the bot can
// send is tested as a string.
import type { GrantView, Notice, Spending } from "../../gateway/src/contract";
import type { UsageSummary } from "../../telemetry/src/contract";
import type { CardView } from "./clientwire";
import type { Project, Session, Shown, Turn } from "./model";
import type { Schedule } from "./schedule";
import { TEXT_LIMIT, cut } from "./wire";

export const MESSAGE_LIMIT = TEXT_LIMIT;
/** Telegram rate-limits edits; a status message is repainted at most this often, the latest state winning. */
export const REPAINT_MS = 1500;

export function escape(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function attr(text: string): string {
  return escape(text).replace(/"/g, "&quot;");
}

export function shortId(session: string): string {
  return session.slice(0, 4);
}

export function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m`;
}

export function tokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

export function dollars(usd: number): string {
  return usd > 0 && usd < 0.01 ? `$${usd.toFixed(4)}` : `$${usd.toFixed(2)}`;
}

/** "Dec 7 09:05" in the Desk's zone. */
export function clock(at: number, timezone: string): string {
  return new Intl.DateTimeFormat("en-US", { timeZone: timezone, month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
    .format(at)
    .replace(",", "");
}

/** What a turn should look like in the chat: a reaction on the owner's message once it finished (until then it keeps
 * the webhook's acknowledgement), the pages under it, and the draft streaming in while it runs. Page 0 is the status message (statusLine while running, finishedLine once done); the reply
 * pages (replyMessages) follow once the turn finished, as new messages so the phone notifies. */
export interface View {
  reaction: "✅" | "⚠️" | null;
  pages: readonly string[];
  draft: string | null;
}

export function view(turn: Turn, session: Session, timezone: string): View {
  if (turn.state === "finished") {
    const reaction = turn.message === null ? null : turn.outcome?.kind === "done" ? "✅" : "⚠️";
    return { reaction, pages: [finishedLine(turn, session, timezone), ...replyMessages(turn.reply ?? "")], draft: null };
  }
  if (turn.state !== "started") return { reaction: null, pages: [], draft: null };
  const text = [...turn.steps].reverse().find((s) => s.kind === "text");
  return { reaction: null, pages: [statusLine(turn, session)], draft: text?.kind === "text" ? cut(text.text, MESSAGE_LIMIT) : null };
}

/** One Telegram call that brings `shown` closer to `want`. */
export type PaintStep =
  | { act: "react"; emoji: string }
  /** The reply as it is written, streamed into the topic with sendMessageDraft (private chats, Bot API 9.3+): the
   * owner reads Claude Code's text as it comes, as in a terminal. The final reply is then posted as real pages. */
  | { act: "draft"; text: string }
  | { act: "post"; page: number; html: string }
  | { act: "edit"; page: number; message: number; html: string };

/** The calls that turn `shown` into `want`: missing pages posted in order (so a finished reply goes out before the
 * status edit), then changed pages edited, then the draft, then the reaction. Empty when they match, so "repaint until
 * empty" is the whole retry rule: a Telegram call that failed or timed out is simply listed again on the next pass.
 * Pages are never deleted. A post whose answer was lost may show twice; that is the one duplicate this rule accepts. */
export function paintSteps(want: View, shown: Shown): PaintStep[] {
  const steps: PaintStep[] = [];
  for (let page = shown.pages.length; page < want.pages.length; page++) steps.push({ act: "post", page, html: want.pages[page]! });
  shown.pages.forEach((p, page) => {
    const html = want.pages[page];
    if (html !== undefined && html !== p.html) steps.push({ act: "edit", page, message: p.message, html });
  });
  if (want.draft !== null && want.draft !== shown.draft) steps.push({ act: "draft", text: want.draft });
  if (want.reaction !== null && want.reaction !== shown.reaction) steps.push({ act: "react", emoji: want.reaction });
  return steps;
}

/** `shown` after `step` succeeded, with the message id Telegram returned for a post. */
export function painted(shown: Shown, step: PaintStep, posted: number | null): Shown {
  switch (step.act) {
    case "react":
      return { ...shown, reaction: step.emoji };
    case "draft":
      return { ...shown, draft: step.text };
    case "post": {
      if (posted === null) return shown;
      const pages = [...shown.pages];
      pages[step.page] = { message: posted, html: step.html };
      return { ...shown, pages };
    }
    case "edit":
      return { ...shown, pages: shown.pages.map((p, i) => (i === step.page ? { ...p, html: step.html } : p)) };
  }
}

const STEP_TEXT = 120;

/** The status message of a running turn: "⚙️ Working · 3f2a" and the last few steps. It holds no clock, so it changes
 * only when the work does, and a repaint is never just a timer. */
export function statusLine(turn: Turn, session: Session): string {
  const lines = turn.steps.map((s) =>
    s.kind === "tool" ? `• ${escape(s.name)}${s.summary ? ` ${escape(s.summary)}` : ""}` : `• 💬 ${escape(cut(s.text.replace(/\s+/g, " ").trim(), STEP_TEXT))}`,
  );
  return [`⚙️ Working · ${shortId(session.id)}`, ...lines].join("\n");
}

/** The status message once the turn finished: outcome, duration, the turn's API-equivalent model cost and tokens. The
 * reply itself is a separate new message, because an edit does not notify the owner and a finished turn should. */
export function finishedLine(turn: Turn, session: Session, timezone: string): string {
  const took = duration((turn.finishedAt ?? 0) - (turn.startedAt ?? turn.queuedAt));
  const id = shortId(session.id);
  const outcome = turn.outcome ?? { kind: "interrupted" };
  switch (outcome.kind) {
    case "done": {
      const u = turn.usage;
      const cost = u ? ` · ${dollars(u.apiEquivalentUsd)} · ${tokens(u.inputTokens + u.cacheReadTokens + u.cacheCreationTokens)} in · ${tokens(u.outputTokens)} out` : "";
      return `✅ Done · ${id} · ${took}${cost}`;
    }
    case "error":
      return `⚠️ Error · ${id} · ${took}\n${escape(cut(outcome.message, 500))}`;
    case "stopped":
      return `⏹ Stopped · ${id} · ${took}`;
    case "interrupted":
      return `⚠️ Interrupted · ${id}: the box restarted mid-turn, and the turn was not run again.`;
    case "in-terminal":
      return `🖥 In use in a terminal · ${id}: this session is open in a terminal on ${escape(session.project)}'s Sprite. Close it there, or /new for a fresh session.`;
    case "limited":
      return `⏳ Usage limit · ${id}${outcome.until === null ? "" : ` · resets ${clock(outcome.until, timezone)}`}`;
  }
}

/** Inline markdown on escaped text: code spans, bold, links. Code spans are cut out first so nothing inside them is
 * read as markdown. */
function inline(text: string): string {
  const spans: string[] = [];
  const held = text.replace(/`([^`\n]+)`/g, (_, code: string) => `\u0000${spans.push(`<code>${escape(code)}</code>`) - 1}\u0000`);
  return escape(held)
    .replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>")
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label: string, href: string) => `<a href="${href.replace(/"/g, "&quot;")}">${label}</a>`)
    .replace(/\u0000(\d+)\u0000/g, (_, i: string) => spans[Number(i)]!);
}

interface Block {
  fence: string | null;
  lines: string[];
}

function blocks(markdown: string): Block[] {
  const out: Block[] = [];
  let para: string[] = [];
  let fence: Block | null = null;
  const flush = () => {
    if (para.length) out.push({ fence: null, lines: para });
    para = [];
  };
  for (const line of markdown.replace(/\r\n/g, "\n").split("\n")) {
    const marker = /^\s*```\s*([\w+-]*)\s*$/.exec(line);
    if (fence) {
      if (marker && marker[1] === "") {
        out.push(fence);
        fence = null;
      } else fence.lines.push(line);
    } else if (marker) {
      flush();
      fence = { fence: marker[1]!, lines: [] };
    } else if (line.trim() === "") flush();
    else para.push(line);
  }
  if (fence) out.push(fence);
  flush();
  return out;
}

function renderBlock(block: Block): string {
  if (block.fence !== null) {
    const lang = block.fence ? ` class="language-${attr(block.fence)}"` : "";
    return `<pre><code${lang}>${escape(block.lines.join("\n"))}</code></pre>`;
  }
  return block.lines.map((l) => {
    const heading = /^#{1,6}\s+(.*)$/.exec(l);
    return heading ? `<b>${inline(heading[1]!)}</b>` : inline(l);
  }).join("\n");
}

/** A block too long for one message, as several that each fit: by lines, and a line too long by characters. */
function splitBlock(block: Block, limit: number): string[] {
  const out: string[] = [];
  let lines: string[] = [];
  const fits = (ls: string[]) => renderBlock({ fence: block.fence, lines: ls }).length <= limit;
  for (const line of block.lines) {
    if (fits([...lines, line])) {
      lines.push(line);
      continue;
    }
    if (lines.length) out.push(renderBlock({ fence: block.fence, lines }));
    lines = [];
    if (fits([line])) {
      lines = [line];
      continue;
    }
    let rest = line;
    while (rest.length) {
      let n = 1;
      for (let hi = rest.length; n < hi; ) {
        const mid = Math.ceil((n + hi) / 2);
        if (fits([rest.slice(0, mid)])) n = mid;
        else hi = mid - 1;
      }
      out.push(renderBlock({ fence: block.fence, lines: [rest.slice(0, n)] }));
      rest = rest.slice(n);
    }
  }
  if (lines.length) out.push(renderBlock({ fence: block.fence, lines }));
  return out;
}

/** Claude Code's markdown reply as Telegram HTML, split at paragraph boundaries into messages of at most
 * MESSAGE_LIMIT characters. Code fences become <pre>; anything Telegram's HTML subset lacks is escaped text. */
export function replyMessages(markdown: string, limit = MESSAGE_LIMIT): string[] {
  const pages: string[] = [];
  let page = "";
  for (const block of blocks(markdown)) {
    const html = renderBlock(block);
    for (const piece of html.length <= limit ? [html] : splitBlock(block, limit)) {
      if (page && page.length + 2 + piece.length <= limit) page += `\n\n${piece}`;
      else {
        if (page) pages.push(page);
        page = piece;
      }
    }
  }
  if (page) pages.push(page);
  return pages;
}

/** The approval card for a ticket or grant notice: what, how much, and a button to the gateway's passkey page. The card
 * cannot approve anything itself; only the passkey on the gateway's own origin can. */
export function approvalCard(notice: Extract<Notice, { kind: "ticket" | "grant" }>): { html: string; button: { text: string; url: string } } {
  if (notice.kind === "ticket") {
    const detail = notice.detail ? `\n${escape(cut(notice.detail, 600))}` : "";
    return {
      html: `💳 <b>Approve a paid call?</b>\n<code>${escape(notice.operation)}</code> · ${dollars(notice.priceUsd)}${detail}\nfrom ${escape(notice.machine)}`,
      button: { text: "Approve with passkey", url: notice.approveUrl },
    };
  }
  const asks = [
    notice.capUsd > 0 ? `up to ${dollars(notice.capUsd)}` : "",
    notice.commands ? `${notice.commands} command${notice.commands === 1 ? "" : "s"}` : "",
  ].filter(Boolean).join(" and ");
  return {
    html: `💳 <b>Allow a run budget?</b>\n${escape(notice.label)} · ${asks}\nfrom ${escape(notice.machine)}`,
    button: { text: "Allow with passkey", url: notice.approveUrl },
  };
}

/** The same approval as a card in the client: what is asked, for how much, and by whom. */
export function clientCard(notice: Extract<Notice, { kind: "ticket" | "grant" }>): CardView {
  if (notice.kind === "ticket") {
    const detail = [`${notice.operation} · ${dollars(notice.priceUsd)}`, cut(notice.detail, 600), `from ${notice.machine}`].filter(Boolean).join("\n");
    return { id: notice.ticket, kind: "ticket", title: "Approve a paid call?", detail, state: "open", outcome: null, links: [] };
  }
  const asks = [notice.capUsd > 0 ? `up to ${dollars(notice.capUsd)}` : "", notice.commands ? `${notice.commands} command${notice.commands === 1 ? "" : "s"}` : ""].filter(Boolean).join(" and ");
  return { id: notice.grant, kind: "grant", title: "Allow a run budget?", detail: `${notice.label} · ${asks}\nfrom ${notice.machine}`, state: "open", outcome: null, links: [] };
}

const DECIDED: Record<Extract<Notice, { kind: "decided" }>["status"], string> = {
  approved: "✅ Approved",
  active: "✅ Allowed",
  denied: "⛔ Denied",
  ended: "⏹ Ended",
};

/** The card after its decision: the original with the decision under it; the button is removed by the caller. */
export function decidedCard(notice: Extract<Notice, { kind: "decided" }>, original: string): string {
  return `${original}\n\n${DECIDED[notice.status]}`;
}

/** Why a project's turns or land work wait, said once: the usage limit, or a Sprite that did not answer its doorbell.
 * A Sprite that is waking needs no line: the typing indicator covers it. */
export function waitingLine(project: Project, reason: "unreachable" | "limited", until: number | null, timezone: string): string {
  if (reason === "limited") return `⏳ The usage limit lasts until ${until === null ? "later" : clock(until, timezone)}; this runs then.`;
  return `📴 ${escape(project.name)}'s Sprite did not answer its doorbell; its work waits until its box connects.`;
}

function grantLine(g: GrantView): string {
  return `• ${escape(g.id)} ${g.status} · ${dollars(g.spentUsd)} of ${dollars(g.capUsd)}`;
}

/** /usage: today's model usage (API-equivalent) and calls by operation from telemetry, then what the ledger charged and
 * the open grants from the gateway. */
export function usageReport(usage: UsageSummary, spending: Spending): string {
  const m = usage.model;
  const c = usage.calls;
  const lines = [
    "<b>Today</b>",
    `Model: ${dollars(m.apiEquivalentUsd)} API-equivalent · ${m.requests} requests · ${m.sessions} sessions · ${tokens(m.inputTokens)} in · ${tokens(m.outputTokens)} out`,
    `Calls: ${c.total} (${c.failed} failed, ${c.uncertain} uncertain)`,
    ...c.byOperation.map((o) => `• ${escape(o.operation)} ${o.calls} · ${dollars(o.costUsd)}`),
    `Charged: ${dollars(spending.spentUsd)} (grants ${dollars(spending.byVia.grant)}, tickets ${dollars(spending.byVia.ticket)})`,
  ];
  const open = spending.grants.filter((g) => g.status !== "ended");
  if (open.length) lines.push("Open grants:", ...open.map(grantLine));
  return lines.join("\n");
}

function projectLine(p: { project: Project; connected: boolean }, timezone: string): string {
  const state = p.project.topic === null ? "opening its topic" : p.connected ? "connected" : "asleep";
  const active = p.project.lastActivityAt === null ? "" : ` · last active ${clock(p.project.lastActivityAt, timezone)}`;
  return `• ${escape(p.project.name)}: ${state}${active}`;
}

/** /project list: each project with its Sprite's state and its last activity. */
export function projectList(projects: readonly { project: Project; connected: boolean }[], timezone: string): string {
  if (projects.length === 0) return `No projects yet. A project's topic appears here when its Sprite's box first connects.`;
  return ["<b>Projects</b>", ...projects.map((p) => projectLine(p, timezone))].join("\n");
}

/** /status: each project's Sprite, this topic's current session, and its running turn if any. */
export function statusReport(
  projects: readonly { project: Project; connected: boolean }[],
  session: Session | null,
  running: Turn | null,
  timezone: string,
  now: number,
): string {
  const here =
    session === null
      ? "This topic: no session; the next message starts one."
      : running === null
        ? `This topic: session ${shortId(session.id)}, idle.`
        : `This topic: session ${shortId(session.id)}, ${running.state === "started" ? "running" : "waiting to start"} for ${duration(now - (running.startedAt ?? running.queuedAt))}.`;
  return `${projectList(projects, timezone)}\n${here}`;
}

/** /cron list: each schedule with its project and next fire. */
export function scheduleList(schedules: readonly { schedule: Schedule; next: number }[], timezone: string): string {
  if (schedules.length === 0) return "No schedules. In a project's topic: /cron add <minute> <hour> <day> <month> <weekday> <prompt>.";
  return [
    "<b>Schedules</b>",
    ...schedules.map(
      ({ schedule: s, next }) =>
        `• <code>${escape(s.id)}</code> ${escape(s.cron)} in ${escape(s.project)} · next ${Number.isFinite(next) ? clock(next, timezone) : "never"}\n  ${escape(cut(s.text, 200))}`,
    ),
  ].join("\n");
}
