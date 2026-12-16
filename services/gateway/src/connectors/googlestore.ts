// An account's Google links (grants, each with its refresh token sealed under the KEK with `<account>:google_links:<subject>`
// as associated data) and each bot's connection: one link and the products it may use.
import type { BotId } from "../identity";
import { seal, unseal } from "../seal";
import { GOOGLE_PRODUCTS, type GoogleProduct, PRODUCT_NAMES } from "./google";

export const GOOGLE_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS google_links (subject TEXT PRIMARY KEY, label TEXT NOT NULL, products TEXT NOT NULL, sealed TEXT NOT NULL,
     created_at INTEGER NOT NULL)`,
  "CREATE TABLE IF NOT EXISTS google_connections (bot TEXT PRIMARY KEY, subject TEXT NOT NULL, products TEXT NOT NULL, created_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS google_account (id INTEGER PRIMARY KEY CHECK (id = 1), account TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS google_announced (subject TEXT NOT NULL, key TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (subject, key))",
];
const LINK_COLUMNS = { history_id: "TEXT", watch_expires: "INTEGER" } as const;

/** A link as its watch and calendar see it. */
export interface GoogleWatch {
  subject: string;
  mailbox: string;
  historyId: string | null;
  watchExpires: number | null;
  /** Bots given Gmail, then bots given Calendar. */
  gmail: BotId[];
  calendar: BotId[];
}

export interface GoogleLinkView {
  subject: string;
  label: string;
  products: GoogleProduct[];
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
    const have = new Set(sql.exec("SELECT name FROM pragma_table_info('google_links')").toArray().map((r) => String(r.name)));
    for (const [column, type] of Object.entries(LINK_COLUMNS)) if (!have.has(column)) sql.exec(`ALTER TABLE google_links ADD COLUMN ${column} ${type}`);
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
      .exec("SELECT subject, label, history_id, watch_expires FROM google_links ORDER BY created_at")
      .toArray()
      .map((r) => ({
        subject: String(r.subject),
        mailbox: String(r.label).toLowerCase(),
        historyId: r.history_id === null ? null : String(r.history_id),
        watchExpires: r.watch_expires === null ? null : Number(r.watch_expires),
        gmail: given(String(r.subject), "gmail"),
        calendar: given(String(r.subject), "calendar"),
      }));
  }

  watched(subject: string, historyId: string | null, expires: number | null): void {
    this.sql.exec("UPDATE google_links SET history_id = ?, watch_expires = ? WHERE subject = ?", historyId, expires, subject);
  }

  advance(subject: string, historyId: string): void {
    this.sql.exec("UPDATE google_links SET history_id = ? WHERE subject = ?", historyId, subject);
  }

  /** Records an announcement once: true the first time for `key`. Keys older than a day are dropped. */
  announce(subject: string, key: string, now: number): boolean {
    this.sql.exec("DELETE FROM google_announced WHERE at < ?", now - 86_400_000);
    const before = this.sql.exec("SELECT 1 FROM google_announced WHERE subject = ? AND key = ?", subject, key).toArray().length;
    if (before) return false;
    this.sql.exec("INSERT INTO google_announced (subject, key, at) VALUES (?, ?, ?)", subject, key, now);
    return true;
  }

  links(): GoogleLinkView[] {
    return this.sql
      .exec("SELECT subject, label, products FROM google_links ORDER BY created_at")
      .toArray()
      .map((r) => ({ subject: String(r.subject), label: String(r.label), products: JSON.parse(String(r.products)) as GoogleProduct[] }));
  }

  async link(subject: string, label: string, products: GoogleProduct[], refreshToken: string, now: number): Promise<void> {
    this.sql.exec(
      `INSERT INTO google_links (subject, label, products, sealed, created_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (subject) DO UPDATE SET label = excluded.label, products = excluded.products, sealed = excluded.sealed`,
      subject, label, JSON.stringify(products), await seal(await this.key(), this.where(subject), refreshToken), now,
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
      "INSERT INTO google_connections (bot, subject, products, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (bot) DO UPDATE SET subject = excluded.subject, products = excluded.products",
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

  private where(subject: string): string {
    return `${this.account}:google_links:${subject}`;
  }
}
