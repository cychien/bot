// The owner's computers that run the Bucky app (apps/mac): what each lends the bots, and the links they hold to the Desk.
// What a computer lends stays known while it is away, so a site that opens only through it says so instead of failing.
import type { ComputerFrame, ComputerView, Notice, ToComputer } from "./computerwire";
import { hangUp } from "./terminal";
import type { Lent } from "./wire";

const TAG = "computer";
export const COMPUTERS_TABLE = `CREATE TABLE IF NOT EXISTS computers (id TEXT PRIMARY KEY, name TEXT NOT NULL, lends TEXT NOT NULL, seen_at INTEGER NOT NULL)`;

/** The app pings more often than this. One that did not went away without a word, as a computer that lost its network. */
export const COMPUTER_SILENT_MS = 60_000;

/** On a computer's socket, beside what every device's holds. */
export interface ComputerLink {
  computer: { id: string; ready: boolean } | null;
  /** Its app hears of notices another way, as the one from Apple's stores does by push. */
  quiet?: boolean;
  checkedAt: number;
  session?: string;
}

export class Computers {
  private readonly ctx: DurableObjectState;
  private readonly sql: SqlStorage;

  constructor(ctx: DurableObjectState) {
    this.ctx = ctx;
    this.sql = ctx.storage.sql;
  }

  accept(ws: WebSocket): void {
    this.ctx.acceptWebSocket(ws, [TAG]);
  }

  /** What a computer says of itself. One link per computer: a new one takes the place of what it left behind. */
  said(ws: WebSocket, frame: ComputerFrame, now: number): void {
    for (const { ws: old, link } of this.links(now)) if (old !== ws && link.computer?.id === frame.id) hangUp(old, 1000, "replaced");
    ws.serializeAttachment({ ...(ws.deserializeAttachment() as object), computer: { id: frame.id, ready: frame.ready } });
    if (frame.lends.length === 0) this.sql.exec("DELETE FROM computers WHERE id = ?", frame.id);
    else {
      this.sql.exec(
        "INSERT INTO computers (id, name, lends, seen_at) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name, lends = excluded.lends, seen_at = excluded.seen_at",
        frame.id, frame.name, JSON.stringify(frame.lends), now,
      );
    }
  }

  left(ws: WebSocket, now: number): void {
    const { computer } = ws.deserializeAttachment() as ComputerLink;
    if (computer) this.sql.exec("UPDATE computers SET seen_at = ? WHERE id = ?", now, computer.id);
  }

  /** Hangs up on every computer that went away without a word. Whether there was one. */
  dropSilent(now: number): boolean {
    const here = new Set(this.links(now).map(({ ws }) => ws));
    const silent = this.ctx.getWebSockets(TAG).filter((ws) => ws.readyState === WebSocket.OPEN && !here.has(ws));
    for (const ws of silent) {
      this.left(ws, now);
      hangUp(ws, 4000, "silent");
    }
    return silent.length > 0;
  }

  forget(id: string, now: number): void {
    this.sql.exec("DELETE FROM computers WHERE id = ?", id);
    for (const { ws, link } of this.links(now)) if (link.computer?.id === id) send(ws, { t: "forgotten" });
  }

  views(now: number): ComputerView[] {
    const here = new Set(this.links(now).map(({ link }) => link.computer?.ready && link.computer.id));
    return this.sql
      .exec<{ id: string; name: string; lends: string; seen_at: number }>("SELECT * FROM computers ORDER BY seen_at DESC")
      .toArray()
      .map((r) => ({ id: r.id, name: r.name, lends: JSON.parse(r.lends) as Lent[], here: here.has(r.id), seenAt: r.seen_at }));
  }

  /** What the owner lends their bots, and what of that can be had now. */
  lent(now: number): { lends: Lent[]; here: Lent[] } {
    const views = this.views(now);
    const all = (some: ComputerView[]) => [...new Set(some.flatMap(({ lends }) => lends))].sort();
    return { lends: all(views), here: all(views.filter(({ here }) => here)) };
  }

  /** The link of the computer that lends `what` and is there. Of several it is always the same one, for a website knows a
   * bot by where it came from, and by what that computer's Chrome keeps. */
  lender(what: Lent, now: number): WebSocket | null {
    const here = new Map(this.links(now).flatMap(({ ws, link: { computer } }) => (computer?.ready ? [[computer.id, ws] as const] : [])));
    const lenders = this.sql.exec<{ id: string; lends: string }>("SELECT id, lends FROM computers ORDER BY rowid").toArray();
    const lender = lenders.find(({ id, lends }) => here.has(id) && (JSON.parse(lends) as Lent[]).includes(what));
    return lender ? here.get(lender.id)! : null;
  }

  /** `sessions`: the sign-ins to tell, or every computer's. */
  tell(notice: Notice, now: number, sessions?: ReadonlySet<string>): void {
    for (const { ws, link } of this.hearing(now)) if (!sessions || (link.session && sessions.has(link.session))) send(ws, { t: "notice", ...notice });
  }

  /** The computers a notice reaches now, each by its sign-in and name; one that lends nothing has no name here. */
  told(now: number): { session?: string; name: string }[] {
    const names = new Map(this.views(now).map(({ id, name }) => [id, name]));
    return this.hearing(now).map(({ link: { session, computer } }) => ({ session, name: (computer && names.get(computer.id)) ?? "Mac app" }));
  }

  private hearing(now: number) {
    return this.links(now).filter(({ link }) => !link.quiet);
  }

  private links(now: number): { ws: WebSocket; link: ComputerLink }[] {
    return this.ctx
      .getWebSockets(TAG)
      .filter((ws) => ws.readyState === WebSocket.OPEN)
      .map((ws) => ({ ws, link: ws.deserializeAttachment() as ComputerLink }))
      .filter(({ ws, link }) => now - Math.max(link.checkedAt, this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? 0) < COMPUTER_SILENT_MS);
  }
}

export function isComputer(ws: WebSocket): boolean {
  return "computer" in (ws.deserializeAttachment() as object);
}

export function send(ws: WebSocket, frame: ToComputer): void {
  try {
    ws.send(JSON.stringify(frame));
  } catch {
    // it went away, and says what it lends again when it comes back
  }
}
