// An account's Google links (grants, each with its refresh token sealed under the KEK with `<account>:google_links:<subject>`
// as associated data) and each bot's connection: one link and the products it may use.
import type { BotId } from "../identity";
import { seal, unseal } from "../seal";
import type { ConnectionHealth } from "../connector";
import { GOOGLE_PRODUCTS, type GoogleGrant, type GoogleProduct, PRODUCT_NAMES } from "./google";

export const GOOGLE_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS google_links (subject TEXT PRIMARY KEY, label TEXT NOT NULL, products TEXT NOT NULL, sealed TEXT NOT NULL,
     created_at INTEGER NOT NULL)`,
  "CREATE TABLE IF NOT EXISTS google_connections (bot TEXT PRIMARY KEY, subject TEXT NOT NULL, products TEXT NOT NULL, created_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS google_account (id INTEGER PRIMARY KEY CHECK (id = 1), account TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS google_announced (subject TEXT NOT NULL, key TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (subject, key))",
];
/** `ends_at`: when Google said the grant ends, if it did. `ended`: Google accepts it no more. `watch_refused`: Gmail would
 * not watch the mailbox. `told`: how the connection stood when the Desk last heard of it. */
const COLUMNS = {
  google_links: { history_id: "TEXT", watch_expires: "INTEGER", ends_at: "INTEGER", ended: "INTEGER NOT NULL DEFAULT 0", watch_refused: "INTEGER NOT NULL DEFAULT 0" },
  google_connections: { told: "TEXT" },
} as const;

/** A link as its watch and calendar see it. */
export interface GoogleWatch {
  subject: string;
  mailbox: string;
  historyId: string | null;
  watchExpires: number | null;
  endsAt: number | null;
  ended: boolean;
  /** Bots given Gmail, then bots given Calendar. */
  gmail: BotId[];
  calendar: BotId[];
}

export interface GoogleLinkView {
  subject: string;
  label: string;
  products: GoogleProduct[];
  /** Google accepts its grant no more, so the owner has to give it again. */
  ended: boolean;
}

export interface GoogleConnectionView {
  subject: string;
  label: string;
  products: GoogleProduct[];
}

export class GoogleStore {
  private readonly sql: SqlStorage;
  private readonly key: () => Promise<CryptoKey>;
  private readonly account: string | null;

  constructor(sql: SqlStorage, key: () => Promise<CryptoKey>, account: string | null) {
    this.sql = sql;
    this.key = key;
    this.account = account;
    for (const statement of GOOGLE_SCHEMA) sql.exec(statement);
    for (const [table, columns] of Object.entries(COLUMNS)) {
      const have = new Set(sql.exec("SELECT name FROM pragma_table_info(?)", table).toArray().map((r) => String(r.name)));
      for (const [column, type] of Object.entries(columns)) if (!have.has(column)) sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    }
    if (account) sql.exec("INSERT OR IGNORE INTO google_account (id, account) VALUES (1, ?)", account);
  }

  /** The account these links belong to, for the alarm, which no caller names. */
  static account(sql: SqlStorage): string | null {
    const have = sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'google_account'").toArray().length > 0;
    return have ? (sql.exec<{ account: string }>("SELECT account FROM google_account").toArray()[0]?.account ?? null) : null;
  }

  watches(): GoogleWatch[] {
    const bots = this.sql.exec("SELECT bot, subject, products FROM google_connections").toArray();
    const given = (subject: string, product: GoogleProduct) =>
      bots.filter((b) => b.subject === subject && (JSON.parse(String(b.products)) as GoogleProduct[]).includes(product)).map((b) => String(b.bot) as BotId);
    return this.sql
      .exec("SELECT subject, label, history_id, watch_expires, ends_at, ended FROM google_links ORDER BY created_at")
      .toArray()
      .map((r) => ({
        subject: String(r.subject),
        mailbox: String(r.label).toLowerCase(),
        historyId: r.history_id === null ? null : String(r.history_id),
        watchExpires: r.watch_expires === null ? null : Number(r.watch_expires),
        endsAt: r.ends_at === null ? null : Number(r.ends_at),
        ended: r.ended === 1,
        gmail: given(String(r.subject), "gmail"),
        calendar: given(String(r.subject), "calendar"),
      }));
  }

  watched(subject: string, historyId: string | null, expires: number | null): void {
    this.sql.exec("UPDATE google_links SET history_id = ?, watch_expires = ?, watch_refused = 0 WHERE subject = ?", historyId, expires, subject);
  }

  watchRefused(subject: string): void {
    this.sql.exec("UPDATE google_links SET watch_expires = NULL, watch_refused = 1 WHERE subject = ?", subject);
  }

  /** Google still accepts a grant past the end it had given. */
  lasts(subject: string): void {
    this.sql.exec("UPDATE google_links SET ends_at = NULL WHERE subject = ?", subject);
  }

  /** Whether that was news. */
  stands(subject: string, ended: boolean): boolean {
    return this.sql.exec("UPDATE google_links SET ended = ? WHERE subject = ? AND ended != ?", Number(ended), subject, Number(ended)).rowsWritten > 0;
  }

  /** The bots whose Google stands other than the Desk last heard, and how it stands. */
  untold(hearsMail: boolean): { bot: BotId; health: ConnectionHealth }[] {
    return this.sql
      .exec("SELECT c.bot, c.products, c.told, l.ended, l.watch_refused FROM google_connections c JOIN google_links l ON l.subject = c.subject")
      .toArray()
      .flatMap((r) => {
        const products = JSON.parse(String(r.products)) as GoogleProduct[];
        const without = (product: GoogleProduct) => `This bot's Google connection does not include ${PRODUCT_NAMES[product]}. The owner adds it in the bot's Connections.`;
        const missing: ConnectionHealth["missing"] = {};
        if (!products.includes("gmail")) missing["google.mail"] = without("gmail");
        else if (!hearsMail || r.watch_refused === 1) missing["google.mail"] = "Gmail does not tell this Bucky about new mail.";
        if (!products.includes("calendar")) missing["google.event_soon"] = without("calendar");
        const health = { ended: r.ended === 1, missing };
        return r.told === JSON.stringify(health) ? [] : [{ bot: String(r.bot) as BotId, health }];
      });
  }

  told(bot: BotId, health: ConnectionHealth): void {
    this.sql.exec("UPDATE google_connections SET told = ? WHERE bot = ?", JSON.stringify(health), bot);
  }

  advance(subject: string, historyId: string): void {
    this.sql.exec("UPDATE google_links SET history_id = ? WHERE subject = ?", historyId, subject);
  }

  wasAnnounced(subject: string, key: string): boolean {
    return this.sql.exec("SELECT 1 FROM google_announced WHERE subject = ? AND key = ?", subject, key).toArray().length > 0;
  }

  /** Remembers it for a day. */
  announced(subject: string, key: string, now: number): void {
    this.sql.exec("DELETE FROM google_announced WHERE at < ?", now - 86_400_000);
    this.sql.exec("INSERT OR IGNORE INTO google_announced (subject, key, at) VALUES (?, ?, ?)", subject, key, now);
  }

  links(): GoogleLinkView[] {
    return this.sql
      .exec("SELECT subject, label, products, ended FROM google_links ORDER BY created_at")
      .toArray()
      .map((r) => ({ subject: String(r.subject), label: String(r.label), products: JSON.parse(String(r.products)) as GoogleProduct[], ended: r.ended === 1 }));
  }

  /** A grant given again starts a new watch, which catches up on what came while there was none. */
  async link({ subject, email, products, refreshToken, endsAt }: GoogleGrant, now: number): Promise<void> {
    this.sql.exec(
      `INSERT INTO google_links (subject, label, products, sealed, created_at, ends_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (subject) DO UPDATE SET label = excluded.label, products = excluded.products, sealed = excluded.sealed, ends_at = excluded.ends_at,
         ended = 0, watch_expires = NULL, watch_refused = 0`,
      subject, email, JSON.stringify(products), await seal(await this.key(), this.where(subject), refreshToken), now, endsAt,
    );
    for (const c of this.sql.exec("SELECT bot, products FROM google_connections WHERE subject = ?", subject).toArray()) {
      const kept = (JSON.parse(String(c.products)) as GoogleProduct[]).filter((p) => products.includes(p));
      this.sql.exec("UPDATE google_connections SET products = ? WHERE bot = ?", JSON.stringify(kept), c.bot);
    }
  }

  async refreshToken(subject: string): Promise<string | null> {
    const row = this.sql.exec("SELECT sealed FROM google_links WHERE subject = ?", subject).toArray()[0];
    return row ? unseal(await this.key(), this.where(subject), String(row.sealed)) : null;
  }

  /** Gives `bot` the picked products of one link, which must all be granted, or says why not. */
  attach(bot: BotId, subject: string, picks: GoogleProduct[], now: number): GoogleConnectionView | { error: string } {
    const link = this.links().find((l) => l.subject === subject);
    if (!link) return { error: "Connect that Google account first." };
    if (picks.length === 0) return { error: "Pick at least one of Gmail, Calendar, and Drive." };
    const missing = picks.filter((p) => !link.products.includes(p));
    if (missing.length) return { error: `${link.label} did not give Bucky ${missing.map((p) => PRODUCT_NAMES[p]).join(" or ")}. Connect Google again and allow it.` };
    const products = GOOGLE_PRODUCTS.filter((p) => picks.includes(p));
    this.sql.exec(
      "INSERT INTO google_connections (bot, subject, products, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (bot) DO UPDATE SET subject = excluded.subject, products = excluded.products, told = NULL",
      bot, subject, JSON.stringify(products), now,
    );
    return { subject, label: link.label, products };
  }

  connection(bot: BotId): GoogleConnectionView | null {
    const row = this.sql
      .exec("SELECT c.subject, c.products, l.label FROM google_connections c JOIN google_links l ON l.subject = c.subject WHERE c.bot = ?", bot)
      .toArray()[0];
    return row ? { subject: String(row.subject), label: String(row.label), products: JSON.parse(String(row.products)) as GoogleProduct[] } : null;
  }

  detach(bot: BotId): void {
    this.sql.exec("DELETE FROM google_connections WHERE bot = ?", bot);
  }

  /** The grants that no bot uses, and when each was given. */
  unused(): { subject: string; since: number }[] {
    return this.sql
      .exec("SELECT subject, created_at FROM google_links WHERE subject NOT IN (SELECT subject FROM google_connections)")
      .toArray()
      .map((r) => ({ subject: String(r.subject), since: Number(r.created_at) }));
  }

  /** Forgets a grant that no bot uses, and says what is left to end at Google. Null while a bot still uses it. */
  async drop(subject: string): Promise<{ refreshToken: string | null; watching: boolean } | null> {
    const refreshToken = await this.refreshToken(subject).catch(() => null);
    if (this.sql.exec("SELECT 1 FROM google_connections WHERE subject = ? LIMIT 1", subject).toArray().length) return null;
    const [link] = this.sql.exec("DELETE FROM google_links WHERE subject = ? RETURNING watch_expires", subject).toArray();
    this.sql.exec("DELETE FROM google_announced WHERE subject = ?", subject);
    return { refreshToken, watching: link?.watch_expires != null };
  }

  private where(subject: string): string {
    return `${this.account}:google_links:${subject}`;
  }
}
