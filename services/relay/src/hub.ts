// RepoHub: everything the relay does for one repository, one thing at a time.
//
// A delivery never does work. `deliver` writes "look at this again" and sets the alarm to now; `alarm` is the only
// place GitHub is read or written. So:
//   - events for the same pull request collapse: ten check runs finishing cost one read, not ten;
//   - the periodic reconcile is the same code with everything marked, not a second path;
//   - work survives an eviction or a crash: the marks are in storage, and a failed alarm runs again;
//   - nothing runs twice at once: an object's alarm never overlaps itself, which is the serialization GitHub's stack
//     lock asks for.
//
// What to do is `drive`'s, over a fresh read. What needs an agent is not decided here at all: the hub tells the inbox
// which pull request and what happened, and `land.py next` on a runner decides.
//
// Storage holds marks and caches only. Losing all of it costs one sweep.
import { DurableObject } from "cloudflare:workers";
import { drive } from "./drive";
import type { Env, LandReview, RepoName } from "./env";
import { GitHub, type Read } from "./github";
import type { Delivery, Reason, Touch } from "./webhook";

export const SWEEP_MS = 5 * 60_000;
export const SEEN_MS = 24 * 3600_000;
export const RETRY_MS = 30_000;
/** What to read again, as stored: a Touch with the reasons and times of every delivery that named it, and a version
 * that rises with each, so the alarm clears only what it read. */
export interface Mark {
  touch: Touch;
  reasons: readonly Reason[];
  firstAt: number;
  lastAt: number;
  version: number;
}

const keyOf = (touch: Touch) => (touch.kind === "base" ? `base:${touch.branch}` : touch.kind === "pull" ? `pull:${touch.number}` : `commit:${touch.sha}`);

/** Whether a mark names this landing: its base or one of its branches moved, one of its pull requests was touched, or a
 * check finished on one of its heads. Pure. */
export function touches(read: Read, mark: Mark): boolean {
  const t = mark.touch;
  if (t.kind === "base") return read.base === t.branch || read.branches.includes(t.branch);
  if (t.kind === "pull") return read.landing.layers.some((l) => l.number === t.number);
  return read.heads.includes(t.sha);
}

/** The reasons to offer the inbox for each pull request of a landing, by number, and the digest to store for each. Pure.
 *
 *   from the marks   every reason a mark on that pull request (or on its head commit) carries
 *   from the read    block "conflict" -> "conflict"; "red" -> "ci"; "answer" -> "review": the reasons no delivery
 *                    carries (a pull request starts to conflict when its base moves) and the ones a lost delivery
 *                    carried. Offered only when `<head>:<block>` differs from `offered`, the digest stored at the last
 *                    offer, so a sweep does not offer the same red head every five minutes
 *
 * This is not a classification: it names what GitHub shows, and `next` decides whether it is a fix round. */
export function agentWork(read: Read, marks: readonly Mark[], offered: ReadonlyMap<number, string>): Map<number, { reasons: Reason[]; digest: string | null }> {
  const out = new Map<number, { reasons: Reason[]; digest: string | null }>();
  const add = (number: number, reason: Reason, digest: string | null) => {
    const entry = out.get(number) ?? { reasons: [], digest: null };
    if (!entry.reasons.includes(reason)) entry.reasons.push(reason);
    if (digest) entry.digest = digest;
    out.set(number, entry);
  };
  const fromBlock = { conflict: "conflict", red: "ci", answer: "review" } as const;
  for (const layer of read.landing.layers) {
    for (const mark of marks) {
      const t = mark.touch;
      const mine = (t.kind === "pull" && t.number === layer.number) || (t.kind === "commit" && t.sha === layer.head);
      if (mine) for (const reason of mark.reasons) if (reason !== "sweep") add(layer.number, reason, null);
    }
    const reason = layer.block && layer.block in fromBlock ? fromBlock[layer.block as keyof typeof fromBlock] : null;
    if (reason) {
      const digest = `${layer.head}:${layer.block}`;
      if (offered.get(layer.number) !== digest) add(layer.number, reason, digest);
    }
  }
  return out;
}

type Row = Record<string, string | number | null>;

export interface Told {
  preview: string | null;
  parked: boolean;
}

/** What chat should hear about reviews after a read, given what it was told:
 *   a review it was not told of, or whose preview link appeared   -> held
 *   one it was told of whose pull request is parked now           -> parked
 *   one it was told was parked that waits for a review again      -> held
 *   one it was told of that left the open list                    -> in `left`, for the caller to ask GitHub how it ended
 * One approved and waiting to merge says nothing: its card stays open until the merge. Pure. */
export function reviewDelta(repo: RepoName, told: ReadonlyMap<number, Told>, landings: readonly Read[]) {
  const slugged = `${repo.owner}/${repo.name}`.toLowerCase();
  const url = (n: number) => `https://github.com/${repo.owner}/${repo.name}/pull/${n}`;
  const closing = (number: number): Omit<LandReview, "state"> => ({ repo: slugged, number, title: "", url: url(number), preview: null });
  const open = new Map(landings.flatMap((r) => r.landing.layers.map((l) => [l.number, l] as const)));
  const reviews: LandReview[] = landings
    .flatMap((l) => l.reviews)
    .filter((r) => open.get(r.number)?.block !== "parked" && (told.get(r.number)?.parked !== false || told.get(r.number)?.preview !== r.preview))
    .map((r) => ({ repo: slugged, number: r.number, title: r.title, url: url(r.number), preview: r.preview, state: "held" as const }));
  const left: number[] = [];
  for (const [number, { parked }] of told) {
    const layer = open.get(number);
    if (!layer) left.push(number);
    else if (layer.block === "parked" && !parked) reviews.push({ ...closing(number), state: "parked" });
  }
  return { reviews, left, closing };
}

export function departed(known: Iterable<number>, landings: readonly Read[]): number[] {
  const open = new Set(landings.flatMap((r) => r.landing.layers.map((l) => l.number)));
  return [...known].filter((number) => !open.has(number));
}

export class RepoHub extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    sql.exec("CREATE TABLE IF NOT EXISTS seen (id TEXT PRIMARY KEY, at INTEGER NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS mark (key TEXT PRIMARY KEY, touch TEXT NOT NULL, reasons TEXT NOT NULL, first_at INTEGER NOT NULL, last_at INTEGER NOT NULL, version INTEGER NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS offered (number INTEGER PRIMARY KEY, digest TEXT NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS rewritten (branch TEXT PRIMARY KEY, at INTEGER NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS gate (branch TEXT PRIMARY KEY, at INTEGER NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS reviewing (number INTEGER PRIMARY KEY, preview TEXT, parked INTEGER NOT NULL DEFAULT 0)");
    if (!sql.exec("SELECT 1 FROM pragma_table_info('reviewing') WHERE name = 'parked'").toArray().length) {
      sql.exec("ALTER TABLE reviewing ADD COLUMN parked INTEGER NOT NULL DEFAULT 0");
    }
    sql.exec("CREATE TABLE IF NOT EXISTS landing (number INTEGER PRIMARY KEY)");
  }

  private meta(key: string): string | null {
    const row = this.ctx.storage.sql.exec<Row>("SELECT value FROM meta WHERE key = ?", key).toArray()[0];
    return row ? String(row.value) : null;
  }

  private setMeta(key: string, value: string): void {
    this.ctx.storage.sql.exec("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, value);
  }

  /** One verified delivery. "duplicate" when its id (the hash of its signed body) was seen in the last SEEN_MS, and nothing changes. Otherwise the
   * id is recorded, a force push's time is kept for its branch, its touch is merged into the marks (one row per pull
   * request, commit, or base branch), and the alarm is set to now. No fetch, so it returns in milliseconds and two deliveries cannot interleave. */
  async deliver(delivery: Delivery, at: number): Promise<"marked" | "duplicate"> {
    const sql = this.ctx.storage.sql;
    if (sql.exec("SELECT id FROM seen WHERE id = ?", delivery.id).toArray().length) return "duplicate";
    sql.exec("INSERT INTO seen (id, at) VALUES (?, ?)", delivery.id, at);
    this.setMeta("repo", `${delivery.repo.owner}/${delivery.repo.name}`);
    const t = delivery.touch;
    if (t.kind === "base" && t.rewrittenAt) {
      sql.exec("INSERT INTO rewritten (branch, at) VALUES (?, ?) ON CONFLICT(branch) DO UPDATE SET at = MAX(rewritten.at, excluded.at)", t.branch, t.rewrittenAt);
    }
    if (t.kind === "base" && t.gateAt) {
      sql.exec("INSERT INTO gate (branch, at) VALUES (?, ?) ON CONFLICT(branch) DO UPDATE SET at = MAX(gate.at, excluded.at)", t.branch, t.gateAt);
    }
    this.mark(t, at);
    await this.ctx.storage.setAlarm(at);
    return "marked";
  }

  private mark(touch: Touch, at: number): void {
    const key = keyOf(touch);
    const reason = "reason" in touch ? touch.reason : null;
    const row = this.ctx.storage.sql.exec<Row>("SELECT * FROM mark WHERE key = ?", key).toArray()[0];
    const reasons: Reason[] = row ? JSON.parse(String(row.reasons)) : [];
    if (reason && !reasons.includes(reason)) reasons.push(reason);
    this.ctx.storage.sql.exec(
      `INSERT INTO mark (key, touch, reasons, first_at, last_at, version) VALUES (?, ?, ?, ?, ?, 1)
       ON CONFLICT(key) DO UPDATE SET reasons = excluded.reasons, last_at = MAX(mark.last_at, excluded.last_at), version = mark.version + 1`,
      key, JSON.stringify(touch), JSON.stringify(reasons), at, at,
    );
  }

  private marks(): (Mark & { key: string })[] {
    return this.ctx.storage.sql.exec<Row>("SELECT * FROM mark").toArray().map((row) => ({
      key: String(row.key), touch: JSON.parse(String(row.touch)), reasons: JSON.parse(String(row.reasons)),
      firstAt: Number(row.first_at), lastAt: Number(row.last_at), version: Number(row.version),
    }));
  }

  /** The one loop.
   *
   *   marks = every row of mark; sweep = now >= sweep_at
   *   no marks and not sweep        -> set the alarm to sweep_at; return
   *   state = new GitHub(env, repo).read(rewritten, gates), when each branch was last force-pushed and its gate changed
   *     any failure                 -> log; set the alarm to now + RETRY_MS; return, the marks kept
   *   not state.gated               -> drop the marks, set no alarm; return
   *   for each landing of state.landings that sweep covers or a mark touches:
   *     for each action of drive(landing.landing):
   *       applied = github.apply(action)
   *       restack                   -> inbox.offer(repo, number, "restack", now); stop this landing
   *       done and moved            -> stop this landing: its new heads start checks, whose deliveries mark it again
   *       later                     -> log; go on
   *     for each [number, reasons] of agentWork(landing, marks, offered):
   *       inbox.offer(repo, number, reason, now) for each; store the digest
   *   for each pull request open at the last read and in no landing now that GitHub says merged:
   *     inbox.offer(repo, number, "merged", now)
   *   delete the marks read at the start whose version did not move meanwhile; prune seen older than SEEN_MS, and
   *   rewritten rows whose branch no landing names
   *   sweep_at = now + SWEEP_MS when sweep ran
   *   set the alarm: now when marks remain, sweep_at while state.landings is not empty, else none
   *
   * A throw leaves the marks in place and the runtime calls the alarm again, so every step above is safe to repeat:
   * `drive` over a fresh read gives nothing for what the last attempt finished. */
  async alarm(): Promise<void> {
    const repo = this.repo();
    if (!repo) return;
    const now = Date.now();
    const marks = this.marks();
    const sweepAt = Number(this.meta("sweep_at") ?? 0);
    const sweep = now >= sweepAt;
    if (!marks.length && !sweep) {
      await this.ctx.storage.setAlarm(sweepAt);
      return;
    }
    const github = new GitHub(this.env, repo);
    let state;
    try {
      state = await github.read(this.rewritten(), this.gates());
    } catch (e) {
      console.log(JSON.stringify({ "event.name": "relay.unavailable", repo: `${repo.owner}/${repo.name}`, message: e instanceof Error ? e.message : String(e) }));
      await this.ctx.storage.setAlarm(now + RETRY_MS);
      return;
    }
    if (!state.gated) {
      this.ctx.storage.sql.exec("DELETE FROM mark");
      await this.ctx.storage.deleteAlarm();
      return;
    }
    const offered = new Map(this.ctx.storage.sql.exec<Row>("SELECT number, digest FROM offered").toArray().map((r) => [Number(r.number), String(r.digest)]));
    const inbox = this.env.INBOX.get(this.env.INBOX.idFromName("inbox"));
    for (const read of state.landings) {
      if (!sweep && !marks.some((mark) => touches(read, mark))) continue;
      for (const action of drive(read.landing)) {
        let applied;
        try {
          applied = await github.apply(action);
        } catch (e) {
          applied = { result: "later" as const, note: e instanceof Error ? e.message : String(e) };
        }
        console.log(JSON.stringify({ "event.name": "relay.applied", repo: `${repo.owner}/${repo.name}`, action: action.action, ...applied }));
        if (applied.result === "restack") {
          await inbox.offer(repo, applied.number, "restack", now);
          break;
        }
        if (applied.result === "done" && applied.moved) break;
      }
      for (const [number, work] of agentWork(read, marks, offered)) {
        for (const reason of work.reasons) await inbox.offer(repo, number, reason, now);
        if (work.digest) this.ctx.storage.sql.exec("INSERT INTO offered (number, digest) VALUES (?, ?) ON CONFLICT(number) DO UPDATE SET digest = excluded.digest", number, work.digest);
      }
    }
    await this.tellReviews(github, repo, state.landings);
    await this.offerMerged(github, repo, state.landings, now);
    for (const mark of marks) {
      this.ctx.storage.sql.exec("DELETE FROM mark WHERE key = ? AND version = ?", mark.key, mark.version);
    }
    this.ctx.storage.sql.exec("DELETE FROM seen WHERE at < ?", now - SEEN_MS);
    const open = new Set(state.landings.flatMap((r) => r.landing.layers.map((l) => l.number)));
    for (const number of offered.keys()) if (!open.has(number)) this.ctx.storage.sql.exec("DELETE FROM offered WHERE number = ?", number);
    const branches = new Set(state.landings.flatMap((r) => r.branches));
    for (const branch of this.rewritten().keys()) if (!branches.has(branch)) this.ctx.storage.sql.exec("DELETE FROM rewritten WHERE branch = ?", branch);
    const nextSweep = sweep ? now + SWEEP_MS : sweepAt;
    this.setMeta("sweep_at", String(nextSweep));
    const remaining = this.ctx.storage.sql.exec("SELECT key FROM mark").toArray().length;
    if (remaining) await this.ctx.storage.setAlarm(Date.now());
    else if (state.landings.length) await this.ctx.storage.setAlarm(nextSweep);
    else await this.ctx.storage.deleteAlarm();
  }

  /** Tell chat which pull requests now wait for the owner's review, and which stopped waiting because they merged,
   * closed, or parked; `reviewing` is what chat was last told, so each is said once, and again only when its preview
   * link appears. A parked one stays, for chat to hear how it ended. A pull request approved but not yet merged stays reported until it leaves the open list. A failed
   * delivery changes nothing here, so the next alarm says it again. */
  private async tellReviews(github: GitHub, repo: RepoName, landings: readonly Read[]): Promise<void> {
    if (!this.env.CHAT) return;
    const told = new Map(this.ctx.storage.sql.exec<Row>("SELECT number, preview, parked FROM reviewing").toArray().map((r) => [Number(r.number), { preview: r.preview === null ? null : String(r.preview), parked: r.parked === 1 }]));
    const delta = reviewDelta(repo, told, landings);
    for (const number of delta.left) {
      const ended = await github.ended(number);
      if (ended !== "open") delta.reviews.push({ ...delta.closing(number), state: ended });
    }
    if (!delta.reviews.length) return;
    try {
      await this.env.CHAT.landReview(delta.reviews);
    } catch (e) {
      console.log(JSON.stringify({ "event.name": "relay.land_review_failed", repo: `${repo.owner}/${repo.name}`, message: e instanceof Error ? e.message : String(e) }));
      return;
    }
    for (const r of delta.reviews) {
      if (r.state === "held") this.ctx.storage.sql.exec("INSERT INTO reviewing (number, preview) VALUES (?, ?) ON CONFLICT(number) DO UPDATE SET preview = excluded.preview, parked = 0", r.number, r.preview);
      else if (r.state === "parked") this.ctx.storage.sql.exec("UPDATE reviewing SET parked = 1 WHERE number = ?", r.number);
      else this.ctx.storage.sql.exec("DELETE FROM reviewing WHERE number = ?", r.number);
    }
  }

  /** A pull request GitHub cannot answer for stays in `landing`, so the next alarm asks again. */
  private async offerMerged(github: GitHub, repo: RepoName, landings: readonly Read[], now: number): Promise<void> {
    const sql = this.ctx.storage.sql;
    const known = sql.exec<Row>("SELECT number FROM landing").toArray().map((r) => Number(r.number));
    const inbox = this.env.INBOX.get(this.env.INBOX.idFromName("inbox"));
    for (const number of departed(known, landings)) {
      try {
        if ((await github.ended(number)) === "merged") await inbox.offer(repo, number, "merged", now);
      } catch (e) {
        console.log(JSON.stringify({ "event.name": "relay.merge_check_failed", repo: `${repo.owner}/${repo.name}`, number, message: e instanceof Error ? e.message : String(e) }));
        continue;
      }
      sql.exec("DELETE FROM landing WHERE number = ?", number);
    }
    for (const read of landings) for (const layer of read.landing.layers) sql.exec("INSERT OR IGNORE INTO landing (number) VALUES (?)", layer.number);
  }

  /** When each branch was last force-pushed, from the deliveries: kept while an open landing still names the branch. */
  private gates(): Map<string, number> {
    return new Map(this.ctx.storage.sql.exec<Row>("SELECT branch, at FROM gate").toArray().map((r) => [String(r.branch), Number(r.at)]));
  }

  private rewritten(): Map<string, number> {
    return new Map(this.ctx.storage.sql.exec<Row>("SELECT branch, at FROM rewritten").toArray().map((r) => [String(r.branch), Number(r.at)]));
  }

  private repo(): RepoName | null {
    const value = this.meta("repo");
    if (!value) return null;
    const [owner, name] = value.split("/");
    return { owner, name };
  }
}
