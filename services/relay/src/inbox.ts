// The inbox: the work that needs an agent, one item per pull request, waiting for a runner.
//
// It is a queue, not a record. An item says "this pull request, these things happened"; what to do is decided again
// from GitHub by `land.py next <pr>` on the runner. So the inbox may lose an item (the hub's sweep offers it again) or
// hand one out twice (the second `next` prints a wait), and neither is a wrong act.
//
// One Durable Object for the owner. Its storage is one table, and every transition of a row is a pure function below,
// so the lease rules are tested without a Durable Object.
import { DurableObject } from "cloudflare:workers";
import type { Env, RepoName } from "./env";
import type { Reason } from "./webhook";

export const LEASE_MS = 15 * 60_000;
export const MAX_WAIT_MS = 50_000;
/** How soon chat is told again of work nobody took: a lost tell, or a box that restarted before it leased the item. */
export const RETELL_MS = 5 * 60_000;

/** One pull request's pending work. A row exists exactly while there is work nobody acknowledged. */
export interface Item {
  /** `<owner>/<name>#<number>`: the table's key, so a pull request has at most one item by construction. */
  pr: string;
  repo: RepoName;
  number: number;
  /** Every reason offered since the item opened. */
  reasons: readonly Reason[];
  firstAt: number;
  lastAt: number;
  /** A fresh random token per handout; null while nobody holds the item. An ack, a renew, or a release names the
   * lease it holds, and one that names any other lease changes nothing: the runner that slept through its lease cannot
   * close what another now holds, and a counter would repeat once a closed item's row is made again. */
  lease: string | null;
  /** When the current lease ends; null while nobody holds the item. */
  leasedUntil: number | null;
  /** Not handed out before this time (a release's not-before); 0 for at once. */
  notBefore: number;
  /** An offer arrived while the item was leased: the ack does not close it, it hands it out again. */
  dirty: boolean;
}

/** An item as the runner API sends it. `id` names the item and the lease together and is opaque to the runner. */
export interface WireItem {
  id: string;
  repo: string;
  number: number;
  reasons: Reason[];
  first_at: string;
  last_at: string;
  lease_until: string;
}

const held = (item: Item, now: number) => item.lease !== null && item.leasedUntil !== null && item.leasedUntil > now;

/** The item after `reason` was offered at `at`: a new one, or `item` with the reason merged and `lastAt` moved; dirty
 * when it is leased at `at`. A lease that ran out is dropped, so its holder's late ack cannot close the new work. */
export function offered(item: Item | null, repo: RepoName, number: number, reason: Reason, at: number): Item {
  if (!item) {
    return { pr: `${repo.owner}/${repo.name}#${number}`, repo, number, reasons: [reason], firstAt: at, lastAt: at, lease: null, leasedUntil: null, notBefore: 0, dirty: false };
  }
  const expired = item.lease !== null && !held(item, at);
  return {
    ...item,
    reasons: item.reasons.includes(reason) ? item.reasons : [...item.reasons, reason],
    lastAt: Math.max(item.lastAt, at),
    lease: expired ? null : item.lease,
    leasedUntil: expired ? null : item.leasedUntil,
    dirty: item.dirty || held(item, at),
  };
}

/** Whether the item can be handed out at `now`: not leased (or its lease ran out) and past `notBefore`. */
export function available(item: Item, now: number): boolean {
  return !held(item, now) && item.notBefore <= now;
}

/** The item handed out at `now` under `lease` (a fresh random token): `leasedUntil = now + LEASE_MS`, not dirty. */
export function leased(item: Item, now: number, lease: string): Item {
  return { ...item, lease, leasedUntil: now + LEASE_MS, dirty: false };
}

/** The item after the holder of `lease` acknowledged it: null (closed) when it is not dirty, the item unleased and
 * available at once when it is, and `item` unchanged when `lease` is not the current one. */
export function acked(item: Item, lease: string): Item | null {
  if (item.lease !== lease) return item;
  return item.dirty ? { ...item, lease: null, leasedUntil: null, notBefore: 0, dirty: false } : null;
}

/** The item after the holder of `lease` handed it back: unleased, `notBefore` set. Unchanged for an older lease. */
export function released(item: Item, lease: string, notBefore: number): Item {
  if (item.lease !== lease) return item;
  return { ...item, lease: null, leasedUntil: null, notBefore, dirty: false };
}

/** The item after the holder of `lease` said at `now` that it still works on it: the lease runs LEASE_MS from now.
 * Unchanged for another lease, and for one that already ran out, which the runner must not take back. */
export function renewed(item: Item, lease: string, now: number): Item {
  if (item.lease !== lease || !held(item, now)) return item;
  return { ...item, leasedUntil: now + LEASE_MS };
}

/** `id` of a WireItem, and back: `<pr>@<lease token>`, URL-safe. null for an id this inbox never issued. */
export function wireId(item: Item): string {
  return `${encodeURIComponent(item.pr)}@${item.lease}`;
}

export function parseWireId(id: string): { pr: string; lease: string } | null {
  const match = /^([^@]+)@([0-9a-f]{32})$/.exec(id);
  if (!match) return null;
  try {
    return { pr: decodeURIComponent(match[1]), lease: match[2] };
  } catch {
    return null;
  }
}

function wire(item: Item): WireItem {
  return {
    id: wireId(item),
    repo: `${item.repo.owner}/${item.repo.name}`,
    number: item.number,
    reasons: [...item.reasons],
    first_at: new Date(item.firstAt).toISOString(),
    last_at: new Date(item.lastAt).toISOString(),
    lease_until: new Date(item.leasedUntil ?? 0).toISOString(),
  };
}

function token(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

type Row = Record<string, string | number | null>;

export type Answer = "applied" | "stale" | "unknown";

/** Whether `item` belongs to one of `repos` (lowercase `owner/name`), or `repos` is null for every repository. */
export function among(item: Item, repos: ReadonlySet<string> | null): boolean {
  return repos === null || repos.has(`${item.repo.owner}/${item.repo.name}`.toLowerCase());
}

export function readyRepos(items: readonly Item[], now: number): string[] {
  return [...new Set(items.filter((item) => available(item, now)).map((item) => `${item.repo.owner}/${item.repo.name}`.toLowerCase()))].sort();
}

/** The earliest time after `now` an unavailable item becomes available (a lease end or a not-before), or null. */
export function nextReady(items: readonly Item[], now: number): number | null {
  const times = items.map((item) => Math.max(held(item, now) ? item.leasedUntil! : 0, item.notBefore)).filter((t) => t > now);
  return times.length ? Math.min(...times) : null;
}

/** When chat must next be told: `nextReady`, or RETELL_MS after it was last told (`toldAt`) while an available item
 * waits for a taker, so takes and renews of other items never put the retelling off. */
export function nextTell(items: readonly Item[], now: number, toldAt: number): number | null {
  const retell = items.some((item) => available(item, now)) ? Math.max(toldAt + RETELL_MS, now) : null;
  const times = [nextReady(items, now), retell].filter((t) => t !== null);
  return times.length ? Math.min(...times) : null;
}

export class Inbox extends DurableObject<Env> {
  private waiters = new Set<() => void>();
  /** In memory: an object evicted since forgets it, and only tells chat once more than it had to. */
  private toldAt = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS item (pr TEXT PRIMARY KEY, repo TEXT NOT NULL, number INTEGER NOT NULL,
      reasons TEXT NOT NULL, first_at INTEGER NOT NULL, last_at INTEGER NOT NULL, lease TEXT, leased_until INTEGER,
      not_before INTEGER NOT NULL, dirty INTEGER NOT NULL)`);
  }

  private load(pr: string): Item | null {
    const row = this.ctx.storage.sql.exec<Row>("SELECT * FROM item WHERE pr = ?", pr).toArray()[0];
    return row ? this.decode(row) : null;
  }

  private decode(row: Row): Item {
    const [owner, name] = String(row.repo).split("/");
    return {
      pr: String(row.pr), repo: { owner, name }, number: Number(row.number), reasons: JSON.parse(String(row.reasons)),
      firstAt: Number(row.first_at), lastAt: Number(row.last_at), lease: row.lease === null ? null : String(row.lease),
      leasedUntil: row.leased_until === null ? null : Number(row.leased_until), notBefore: Number(row.not_before), dirty: Number(row.dirty) === 1,
    };
  }

  private save(item: Item): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO item (pr, repo, number, reasons, first_at, last_at, lease, leased_until, not_before, dirty) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(pr) DO UPDATE SET reasons = excluded.reasons, first_at = excluded.first_at, last_at = excluded.last_at, lease = excluded.lease,
       leased_until = excluded.leased_until, not_before = excluded.not_before, dirty = excluded.dirty`,
      item.pr, `${item.repo.owner}/${item.repo.name}`, item.number, JSON.stringify(item.reasons), item.firstAt, item.lastAt,
      item.lease, item.leasedUntil, item.notBefore, item.dirty ? 1 : 0,
    );
  }

  private wake(): void {
    for (const resolve of this.waiters) resolve();
    this.waiters.clear();
  }

  private items(): Item[] {
    return this.ctx.storage.sql.exec<Row>("SELECT * FROM item ORDER BY first_at").toArray().map((r) => this.decode(r));
  }

  /** Set the alarm for the next item to become available, and with `tell`, name the repositories that have work now
   * to chat (phase 2's Desk wakes the Sprite that holds them). Telling twice is harmless: the Desk only marks work due. */
  private async settle(tell: boolean): Promise<void> {
    const now = Date.now();
    const items = this.items();
    const repos = tell ? readyRepos(items, now) : [];
    if (repos.length) this.toldAt = now;
    const next = nextTell(items, now, this.toldAt);
    if (next === null) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(next);
    if (!repos.length || !this.env.CHAT) return;
    this.ctx.waitUntil(
      this.env.CHAT.landWork(repos).catch((error: Error) => console.log(JSON.stringify({ event: "relay.land_work_failed", repos, message: error.message }))),
    );
  }

  /** A released item's not-before or a lease's end came, or work still waits for a taker: tell chat again. */
  async alarm(): Promise<void> {
    this.wake();
    await this.settle(true);
  }

  /** RepoHub's one call: merge `reason` into the pull request's item, and wake a waiting `take` when the item is
   * available. Offering the same reason again changes only `lastAt`. */
  async offer(repo: RepoName, number: number, reason: Reason, at: number): Promise<void> {
    const item = offered(this.load(`${repo.owner}/${repo.name}#${number}`), repo, number, reason, at);
    this.save(item);
    if (available(item, Date.now())) this.wake();
    await this.settle(true);
  }

  private lease(limit: number, now: number, repos: ReadonlySet<string> | null): WireItem[] {
    const out: WireItem[] = [];
    for (const item of this.items()) {
      if (out.length >= limit) break;
      if (!among(item, repos) || !available(item, now)) continue;
      const taken = leased(item, now, token());
      this.save(taken);
      out.push(wire(taken));
    }
    return out;
  }

  /** `GET /v1/inbox`: up to `limit` available items of `repos` (lowercase `owner/name`; null for every repository),
   * oldest `firstAt` first, each leased to the caller. When none is available it waits, at most
   * `min(waitMs, MAX_WAIT_MS)`, for an offer or for the earliest `notBefore` or lease end inside the wait, and answers
   * [] when the wait ends. */
  async take(waitMs: number, limit: number, repos: readonly string[] | null = null): Promise<WireItem[]> {
    const deadline = Date.now() + Math.max(0, Math.min(waitMs, MAX_WAIT_MS));
    const wanted = repos === null ? null : new Set(repos.map((r) => r.toLowerCase()));
    for (;;) {
      const now = Date.now();
      const items = this.lease(limit, now, wanted);
      if (items.length) await this.settle(false);
      if (items.length || now >= deadline) return items;
      const ready = nextReady(this.items().filter((item) => among(item, wanted)), now);
      const until = Math.min(deadline, ready ?? deadline);
      await new Promise<void>((resolve) => {
        const waiters = this.waiters;
        const timer = setTimeout(done, Math.max(1, until - now));
        function done() {
          clearTimeout(timer);
          waiters.delete(done);
          resolve();
        }
        waiters.add(done);
      });
    }
  }

  private async change(id: string, step: (item: Item, lease: string) => Item | null): Promise<Answer> {
    const parsed = parseWireId(id);
    const item = parsed && this.load(parsed.pr);
    if (!parsed || !item) return "unknown";
    if (item.lease !== parsed.lease) return "stale";
    const next = step(item, parsed.lease);
    if (next === null) this.ctx.storage.sql.exec("DELETE FROM item WHERE pr = ?", item.pr);
    else this.save(next);
    const ready = next !== null && available(next, Date.now());
    if (ready) this.wake();
    await this.settle(ready);
    return "applied";
  }

  /** `POST /v1/inbox/<id>/ack`. */
  async ack(id: string): Promise<Answer> {
    return this.change(id, acked);
  }

  /** `POST /v1/inbox/<id>/release`, with the time before which it is not handed out again. */
  async release(id: string, notBefore: number): Promise<Answer> {
    return this.change(id, (item, lease) => released(item, lease, notBefore));
  }

  /** `POST /v1/inbox/<id>/renew`: a lease that ran out is stale, and the runner stops writing for that item. */
  async renew(id: string): Promise<Answer> {
    const now = Date.now();
    const parsed = parseWireId(id);
    const item = parsed && this.load(parsed.pr);
    if (item && parsed && item.lease === parsed.lease && !held(item, now)) return "stale";
    return this.change(id, (it, lease) => renewed(it, lease, now));
  }
}
