import type { PullMode } from "../../../abilities/coding/pull-mode";
import type { CodingEvent } from "./connector";
import type { Env } from "./env";
import { GitHubFailure, expect, github, repoName, type ConnectionToken } from "./github";
import type { AccountId, BotId } from "./identity";
import { codingMode, enableMerge, mergeHead, paused, type Pull } from "./merge";

type Payload = {
  action?: string;
  installation?: { id: number };
  repository?: { id: number; full_name: string; default_branch?: string };
  sender?: { login: string; type: string };
  issue?: { number: number; pull_request?: unknown };
  pull_request?: { number: number; head?: { sha: string } };
  review?: { state: string; body?: string; author_association?: string; commit_id?: string };
  comment?: { body: string; author_association?: string; commit_id?: string };
  check_run?: { head_sha: string };
  check_suite?: { head_sha: string };
  workflow_run?: { head_sha: string };
  sha?: string;
  ref?: string;
};

export interface CodingSignal {
  installation: number;
  repo: number;
  slug: string;
  number?: number;
  head?: string;
  closed?: boolean;
  feedback?: { id: string; login: string; collaborator: boolean };
}

export function codingSignal(name: string, payload: unknown, delivery: string): CodingSignal | null {
  const p = payload as Payload | null;
  const repo = p?.repository;
  if (!p?.installation?.id || !repo?.id || !repoName(repo.full_name)) return null;
  const signal = { installation: p.installation.id, repo: repo.id, slug: repo.full_name };
  if (name === "push") return repo.default_branch && p.ref === `refs/heads/${repo.default_branch}` ? signal : null;
  if (name === "status" || (["check_run", "check_suite", "workflow_run"].includes(name) && p.action === "completed")) {
    const head = p.sha ?? p.check_run?.head_sha ?? p.check_suite?.head_sha ?? p.workflow_run?.head_sha;
    return head ? { ...signal, head } : null;
  }
  if (name === "issue_comment" && !p.issue?.pull_request) return null;
  const number = name === "issue_comment" ? p.issue?.number : p.pull_request?.number;
  if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 1) return null;
  if (name === "pull_request") return { ...signal, number, closed: p.action === "closed" };
  const review = name === "pull_request_review";
  const comment = review ? p.review : p.comment;
  const state = p.review?.state?.toLowerCase();
  if (review && (p.action === "dismissed" || state === "approved")) return { ...signal, number };
  const created = ["issue_comment", "pull_request_review_comment"].includes(name) && p.action === "created";
  if (!created && !(review && p.action === "submitted")) return null;
  if (!comment || p.sender?.type !== "User" || !p.sender.login || (!comment.body?.trim() && state !== "changes_requested")) return null;
  const collaborator = ["OWNER", "MEMBER", "COLLABORATOR"].includes(comment.author_association ?? "");
  return { ...signal, number, head: comment.commit_id ?? p.pull_request?.head?.sha, feedback: { id: delivery, login: p.sender.login, collaborator } };
}

export type Publication = {
  account: AccountId; bot: BotId; installation: number; repo: number; slug: string; number: number;
  head: string; branch: string; base: string; parent: number | null; mode: PullMode;
  /** The owner's message that asked for `/auto`: they are away until this merges. */
  unattended: string | null;
  /** Why one of theirs waits for their approval all the same, until they are told. */
  held: string | null;
};

type Tracked = Publication & {
  login: string; feedback: string | null; sent: string; attempts: number; pending: number; published: number; due: number;
  /** The published commit and every head Bucky made from it by merging the base. */
  heads: string;
  /** When the bot was last asked for a repair. */
  asked: number;
  /** Repairs asked for since the bot last published another commit. */
  idle: number;
  /** What the owner was last told holds it up. */
  told: string | null;
};

type Happened = CodingEvent extends infer E ? E extends CodingEvent ? Omit<E, "repo" | "number" | "head" | "unattended"> : never : never;

/** What a pull request has against it that a repair can mend. */
type Trouble = "review feedback" | "merge conflict" | "outdated branch" | "failed CI";

/** What a pull request that nobody works on waits for, and how long that is nothing to tell its owner. */
type Waits = { why: string; patience: number };

const RETRY = 60_000;
const RECHECK = 10 * RETRY;
const STALL = 120 * RETRY;
const REPAIRS = { attended: 3, unattended: 10, idle: 3 };

const ADDED = {
  published: "INTEGER DEFAULT 0", heads: "TEXT DEFAULT ''", asked: "INTEGER DEFAULT 0", told: "TEXT", unattended: "TEXT", held: "TEXT",
  idle: "INTEGER DEFAULT 0",
};

const ownHeads = (row: Tracked) => new Set([row.head, ...row.heads.split(",")]);

async function approved(path: string, token: string, row: Tracked) {
  type Review = { user: { login: string } | null; state: string; commit_id: string };
  let ok = row.mode === "auto";
  const objections = new Set<string>();
  for (let page = 1; page <= 10; page++) {
    const reviews = await expect<Review[]>(await github(`${path}/reviews?per_page=100&page=${page}`, token), "reviews");
    for (const review of reviews) {
      const login = review.user?.login.toLowerCase();
      if (!login || !["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(review.state)) continue;
      if (review.state === "CHANGES_REQUESTED") objections.add(login);
      else objections.delete(login);
      if (row.mode !== "auto" && login === row.login.toLowerCase()) ok = review.state === "APPROVED" && ownHeads(row).has(review.commit_id);
    }
    if (reviews.length < 100) return ok && !objections.size;
  }
  return false;
}

async function checks(row: Tracked, token: string): Promise<{ state: "failed" | "waiting" | "passed"; open: string[] }> {
  const path = `/repos/${row.slug}/commits/${row.head}`;
  type Status = { state: string; total_count: number; statuses?: { context: string; state: string }[] };
  const status = await expect<Status>(await github(path + "/status", token), "commit status");
  const failed = { state: "failed" as const, open: [] };
  if (["failure", "error"].includes(status.state)) return failed;
  let waiting = status.state !== "success" && status.total_count !== 0;
  const open = waiting ? (status.statuses ?? []).filter((s) => s.state !== "success").map((s) => s.context) : [];
  const passed = new Set<string>();
  const cancelled = new Set<string>();
  type Check = { name: string; status?: string; conclusion: string | null };
  for (let page = 1; page <= 10; page++) {
    const { check_runs } = await expect<{ check_runs: Check[] }>(
      await github(`${path}/check-runs?filter=latest&per_page=100&page=${page}`, token), "checks");
    for (const { name, status, conclusion } of check_runs) {
      const result = !status || status === "completed" ? conclusion ?? "" : "";
      const ci = !["land/policy", "preview/boot"].includes(name);
      if (ci && ["failure", "timed_out", "startup_failure"].includes(result)) return failed;
      if (["success", "skipped", "neutral"].includes(result)) passed.add(name);
      else if (ci && result === "cancelled") cancelled.add(name);
      else {
        waiting = true;
        open.push(name);
      }
    }
    if (check_runs.length < 100) {
      // One that a newer run of the same commit replaced has that run's result under its name.
      if (!waiting && [...cancelled].some((name) => !passed.has(name))) return failed;
      return { state: waiting ? "waiting" : "passed", open };
    }
  }
  return { state: "waiting", open };
}

export class CodingPulls {
  constructor(private sql: SqlStorage, private env: Env) {
    sql.exec(`CREATE TABLE IF NOT EXISTS coding_pulls (
      account TEXT, bot TEXT, installation INTEGER, repo INTEGER, slug TEXT COLLATE NOCASE, number INTEGER,
      head TEXT, branch TEXT, base TEXT, parent INTEGER, mode TEXT, login TEXT, due INTEGER,
      feedback TEXT, sent TEXT DEFAULT '', attempts INTEGER DEFAULT 0, pending INTEGER DEFAULT 0, published INTEGER DEFAULT 0,
      PRIMARY KEY (repo, number))`);
    const columns = new Set(sql.exec<{ name: string }>("SELECT name FROM pragma_table_info('coding_pulls')").toArray().map((c) => c.name));
    for (const [name, type] of Object.entries(ADDED)) if (!columns.has(name)) sql.exec(`ALTER TABLE coding_pulls ADD COLUMN ${name} ${type}`);
    sql.exec("CREATE INDEX IF NOT EXISTS coding_due ON coding_pulls (due)");
    sql.exec("CREATE TABLE IF NOT EXISTS coding_feedback (id TEXT PRIMARY KEY, repo INTEGER, number INTEGER)");
  }

  forget(bot?: BotId) {
    if (bot) this.sql.exec("DELETE FROM coding_pulls WHERE bot = ?", bot);
    else this.sql.exec("DELETE FROM coding_pulls");
    this.trim();
  }

  private trim() {
    this.sql.exec("DELETE FROM coding_feedback WHERE (repo, number) NOT IN (SELECT repo, number FROM coding_pulls)");
  }

  private get(repo: number, number: number) {
    return this.sql.exec<Tracked>("SELECT * FROM coding_pulls WHERE repo = ? AND number = ?", repo, number).toArray()[0];
  }

  automatic(bot: BotId, slug: string, number: number, head: string): boolean {
    return this.sql.exec("SELECT 1 FROM coding_pulls WHERE bot = ? AND slug = ? AND number = ? AND (head = ? OR instr(heads, ?) > 0) AND mode = 'auto' LIMIT 1",
      bot, slug, number, head, head).toArray().length > 0;
  }

  unattended(bot: BotId, slug: string, number: number): string | null {
    return this.sql.exec<{ unattended: string | null }>("SELECT unattended FROM coding_pulls WHERE bot = ? AND slug = ? AND number = ?", bot, slug, number)
      .toArray()[0]?.unattended ?? null;
  }

  register(p: Publication, login: string, revise: boolean, pending: boolean): string | null {
    const old = this.get(p.repo, p.number);
    const matches = (r: Tracked) => r.bot === p.bot && r.installation === p.installation && r.login === login;
    const loosens = old && ((old.mode !== "auto" && p.mode === "auto") || (old.mode === "visual" && p.mode !== "visual"));
    if (old && (!matches(old) || old.branch !== p.branch || (loosens && !p.unattended))) return "Check the original bot, branch and review request.";
    if (revise) {
      if (!old || old.head !== p.head || old.mode !== "auto") return "Only the publishing bot can revise this automatic pull request.";
      this.sql.exec("UPDATE coding_pulls SET pending = 0 WHERE repo = ? AND number = ?", p.repo, p.number);
      return null;
    }
    if (p.parent) {
      const lower = this.get(p.repo, p.parent);
      if (!lower || !matches(lower) || lower.branch !== p.base || (old && p.parent !== old.parent)) return "Use this bot's open parent pull request.";
    } else if (old?.parent) return "Wait for the parent pull request to merge first.";
    const now = Date.now();
    const same = old?.head === p.head;
    // A repair publishes under the request it repairs, so anything else is the owner asking anew.
    const anew = !old || p.unattended !== old.unattended;
    const row: Tracked = {
      ...p, login, heads: p.head, due: now + 5000, published: now, pending: Number(pending),
      feedback: old?.feedback ?? null, sent: same ? old!.sent : "", asked: old?.asked ?? 0,
      attempts: anew ? 0 : old.attempts, idle: same && !anew ? old.idle : 0, told: same && !anew ? old.told : null,
      unattended: p.unattended ?? (p.mode === "auto" ? old?.unattended ?? null : null),
      held: anew || old.mode === "auto" ? p.held : old.held,
    };
    const columns = Object.keys(row);
    this.sql.exec(`INSERT OR REPLACE INTO coding_pulls (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`, ...Object.values(row));
    return null;
  }

  signal(s: CodingSignal) {
    const match = [s.installation, s.repo, s.slug];
    const where = "installation = ? AND repo = ? AND slug = ?";
    const at = Date.now() + 3000;
    if (s.feedback && s.number) {
      const row = this.get(s.repo, s.number);
      if (!row || row.installation !== s.installation || row.slug.toLowerCase() !== s.slug.toLowerCase() ||
          (s.head && !ownHeads(row).has(s.head)) || (!s.feedback.collaborator && s.feedback.login.toLowerCase() !== row.login.toLowerCase())) return false;
      if (!this.sql.exec("INSERT OR IGNORE INTO coding_feedback VALUES (?, ?, ?)", s.feedback.id, s.repo, s.number).rowsWritten) return false;
      this.sql.exec("UPDATE coding_pulls SET feedback = ?, due = min(due, ?), attempts = 0, idle = 0, told = NULL WHERE repo = ? AND number = ?", s.feedback.id, at, s.repo, s.number);
      return true;
    }
    return this.sql.exec(`UPDATE coding_pulls SET due = min(due, ?) WHERE ${where}
      AND (? IS NULL OR head = ?) AND (? IS NULL OR number = ? OR parent = ?)`,
      at, ...match, s.head ?? null, s.head ?? null, s.number ?? null, s.number ?? null, s.closed ? s.number! : null).rowsWritten > 0;
  }

  next() {
    return this.sql.exec<{ due: number | null }>("SELECT min(due) AS due FROM coding_pulls").one().due;
  }

  async run(access: (row: Publication, login: string) => Promise<ConnectionToken | null>) {
    const now = Date.now();
    const rows = this.sql.exec<Tracked>("SELECT * FROM coding_pulls WHERE due <= ? ORDER BY due LIMIT 4", now).toArray();
    for (const row of rows) {
      if (!this.sql.exec("UPDATE coding_pulls SET due = ? WHERE repo = ? AND number = ? AND head = ? AND due <= ?", now + RECHECK, row.repo, row.number, row.head, now).rowsWritten) continue;
      try {
        const active = await this.notify(row, { type: "active" });
        if (!active) continue;
        const busy = active === "busy";
        const token = await access(row, row.login);
        const waits = token ? await this.follow(row, token, busy) : { why: "the bot can no longer write to this repository", patience: RECHECK };
        if (waits && !busy && row.unattended && Date.now() - Math.max(row.published, row.asked) > waits.patience) await this.tell(row, waits.why);
      } catch (error) {
        console.log(JSON.stringify({ "event.name": "gateway.coding_retry", status: (error as { status?: number })?.status }));
        this.lookAgain(row, now + RETRY);
      }
    }
  }

  private lookAgain({ repo, number }: Tracked, at: number) {
    this.sql.exec("UPDATE coding_pulls SET due = min(due, ?) WHERE repo = ? AND number = ?", at, repo, number);
  }

  /** Looks again once the bot may be done with it, less often the longer that takes. */
  private awaitTurn(row: Tracked, least = RETRY) {
    const worked = Date.now() - Math.max(row.published, row.asked);
    this.lookAgain(row, Date.now() + Math.min(RECHECK, Math.max(least, worked / 10)));
  }

  private notify(row: Tracked, event: Happened) {
    const { account, bot, slug, number, head, unattended } = row;
    return this.env.NOTICES?.coding?.(account, bot, { repo: slug, number, head, ...(unattended && { unattended }), ...event });
  }

  /** Tells the owner once what holds it up. */
  private async tell(row: Tracked, reason: string, approval?: true) {
    if (row.told === reason) return;
    const told = await this.notify(row, { type: "blocked", reason, approval });
    if (told === "busy") this.awaitTurn(row);
    else if (told) this.sql.exec("UPDATE coding_pulls SET told = ?, held = NULL WHERE repo = ? AND number = ?", reason, row.repo, row.number);
  }

  /** Merges the base into the pull request's branch, as "Update branch" on GitHub does, and follows the commit that
   * makes. Null when the branch is up to date now, else what is left for the bot. */
  private async update(row: Tracked, base: string, token: string): Promise<Trouble | null> {
    const response = await github(`/repos/${row.slug}/merges`, token, { method: "POST", body: { base: row.branch, head: base } });
    if (response.status === 204) return null;
    if (response.status !== 201) {
      await response.body?.cancel();
      if (response.status >= 500) throw new GitHubFailure(response.status, "update branch");
      return response.status === 409 ? "merge conflict" : "outdated branch";
    }
    const merge = await response.json<{ sha: string; parents: { sha: string }[] }>();
    const now = Date.now();
    // A merge on top of a commit that nobody published is not the pull request as its bot left it.
    this.sql.exec(`UPDATE coding_pulls SET head = ?, heads = heads || ',' || ?, sent = '', published = ?, due = ?,
      pending = CASE WHEN mode = 'auto' THEN 1 ELSE pending END WHERE repo = ? AND number = ? AND head = ?`,
      merge.sha, merge.sha, now, now + 5000, row.repo, row.number, merge.parents[0]!.sha);
    return null;
  }

  /** Mends what it can, and asks the bot for the rest, again when a repair left it as it was. */
  private async mend(row: Tracked, found: Trouble[], base: string, token: string, busy: boolean, unchanged: () => Promise<boolean>) {
    const { repo, number, head } = row;
    const sent = row.sent.split(",");
    const again = row.asked + RECHECK;
    const asked = (t: Trouble) => t !== "review feedback" && sent.includes(t) && Date.now() < again;
    if (found.every(asked)) return this.lookAgain(row, again);
    if (busy) return this.awaitTurn(row);
    let reasons = found;
    // A held preview shows one commit, so only the bot can move it.
    if (found.length === 1 && found[0] === "outdated branch" && row.mode !== "visual") {
      const left = await this.update(row, base, token);
      if (!left) return;
      if (asked(left)) return this.lookAgain(row, again);
      reasons = [left];
    }
    // The last check that ends brings this look and GitHub's own merge at the same moment.
    if (!await unchanged()) return this.lookAgain(row, Date.now() + 5000);
    const limit = row.unattended ? REPAIRS.unattended : REPAIRS.attended;
    if (row.attempts >= limit) return this.tell(row, `${reasons.join(", ")} after ${limit} repairs`);
    if (row.idle >= REPAIRS.idle) return this.tell(row, `${reasons.join(", ")} after ${REPAIRS.idle} repairs that changed nothing`);
    const id = row.feedback ?? `${reasons.join(",")}:${row.asked}`;
    if (await this.notify(row, { type: "repair", reasons, id }) !== true) return;
    this.sql.exec(`UPDATE coding_pulls SET sent = ?, attempts = attempts + 1, idle = idle + 1, asked = ?,
      feedback = CASE WHEN feedback = ? THEN NULL ELSE feedback END WHERE repo = ? AND number = ? AND head = ?`,
      [...new Set([...sent, ...reasons])].filter(Boolean).join(","), Date.now(), row.feedback, repo, number, head);
  }

  private async follow(row: Tracked, { token, managed }: ConnectionToken, busy: boolean): Promise<Waits | void> {
    const { repo, number, head, slug } = row;
    const path = `/repos/${slug}/pulls/${number}`;
    const current = () => {
      const saved = this.get(repo, number);
      return saved?.head === head && saved.published === row.published && saved.mode === row.mode && saved.pending === row.pending && saved.feedback === row.feedback;
    };
    const read = async () => expect<Pull>(await github(path, token), "pull request");
    let pull = await read();
    if (pull.state === "closed") {
      const told = await this.notify(row, { type: pull.merged ? "merged" : "closed" });
      if (told === "busy") this.awaitTurn(row, 10_000);
      else if (told) {
        this.sql.exec("DELETE FROM coding_pulls WHERE repo = ? AND number = ? AND head = ?", repo, number, head);
        this.trim();
      }
      return;
    }
    const valid = (p: Pull) => p.state === "open" && p.head.sha === head && p.head.ref === row.branch &&
      codingMode(this.env, p, repo) === row.mode && !paused(p) && current();
    if (paused(pull) || !current()) return;
    if (!valid(pull)) return { why: "it changed on GitHub since the bot published it", patience: STALL };
    const base = pull.base.repo.default_branch;
    if (managed && (managed.branch !== base || pull.auto_merge)) return;
    let waiting = false;
    if (row.parent) {
      if (pull.auto_merge || (pull.base.ref !== row.base && pull.base.ref !== base)) return;
      const lower = await expect<Pull>(await github(`/repos/${slug}/pulls/${row.parent}`, token), "parent pull request");
      if (lower.base.repo.id !== repo || lower.head.ref !== row.base) return;
      if (lower.merged && lower.base.ref === base) {
        if (!current()) return;
        if (pull.base.ref !== base) {
          await expect(await github(path, token, { method: "PATCH", body: { base } }), "retarget pull request");
          pull = await read();
          if (!valid(pull) || pull.base.ref !== base) return;
        }
      } else if (lower.state === "open") waiting = true;
      else {
        if (await this.notify(row, { type: "blocked", reason: "parent closed without merging" })) {
          this.sql.exec("DELETE FROM coding_pulls WHERE repo = ? AND number = ? AND head = ?", repo, number, head);
          this.trim();
        }
        return;
      }
    } else if (pull.base.ref !== base) return { why: "its base branch changed on GitHub", patience: STALL };
    if (row.held) await this.tell(row, row.held, true);
    const conflict = !waiting && (pull.mergeable === false || pull.mergeable_state === "dirty");
    let behind = !waiting && pull.mergeable_state === "behind";
    if (row.parent && !waiting && !conflict && !behind && pull.base.sha) {
      const comparison = await expect<{ behind_by: number }>(
        await github(`/repos/${slug}/compare/${pull.base.sha}...${head}?per_page=1`, token), "stack base");
      behind = comparison.behind_by > 0;
    }
    const ci = await checks(row, token);
    if (!current()) return;
    if (row.parent && !waiting) {
      this.sql.exec("UPDATE coding_pulls SET parent = NULL, base = ? WHERE repo = ? AND number = ?", base, repo, number);
    }
    const found: Trouble[] = [];
    if (row.feedback) found.push("review feedback");
    if (conflict) found.push("merge conflict");
    else if (behind) found.push("outdated branch");
    if (ci.state === "failed") found.push("failed CI");
    if (found.length) return this.mend(row, found, base, token, busy, async () => valid(await read()));
    if (waiting) return;
    if (pull.mergeable === null || pull.mergeable_state === "unknown") {
      this.lookAgain(row, Date.now() + 15_000);
      return { why: "GitHub has not said whether it can merge", patience: STALL };
    }
    const checking = { why: `its checks have not finished${ci.open.length ? `: ${ci.open.slice(0, 3).join(", ")}` : ""}`, patience: STALL };
    if (managed) {
      if (row.mode === "auto" && !row.pending) return;
      const eligible = row.published + RETRY;
      if (ci.state === "waiting" || Date.now() < eligible) {
        this.lookAgain(row, Date.now() < eligible ? eligible : Date.now() + RETRY);
        return checking;
      }
    }
    if (row.mode === "auto" && !managed) {
      if (row.pending) {
        const answer = await enableMerge(path, pull, token);
        if ("error" in answer) throw new Error(answer.error);
        this.sql.exec("UPDATE coding_pulls SET pending = 0 WHERE repo = ? AND number = ? AND head = ?", repo, number, head);
        return;
      }
      if (!pull.auto_merge) return { why: "auto-merge is off on GitHub", patience: STALL };
      if (ci.state === "waiting") return checking;
      if (pull.mergeable_state === "blocked") return { why: "GitHub requires something more before it merges, such as a review", patience: RECHECK };
      // GitHub's auto-merge can miss the last check.
      if (pull.mergeable_state === "clean") await mergeHead(path, head, token);
      return;
    }
    if (!await approved(path, token, row)) {
      return row.mode === "auto" ? { why: "a reviewer's request for changes is still open on GitHub", patience: RECHECK } : undefined;
    }
    if (!current()) return;
    const latest = await read();
    if (!valid(latest) || latest.base.ref !== base || latest.auto_merge || !["clean", "has_hooks"].includes(latest.mergeable_state ?? "")) return;
    if (managed && (latest.mergeable !== true || latest.base.sha !== pull.base.sha)) return;
    const result = await mergeHead(path, head, token, managed?.method);
    if ("error" in result) throw new Error(result.error);
  }
}
