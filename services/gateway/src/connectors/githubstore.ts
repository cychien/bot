// An account's GitHub links (installations it proved it can see) and each bot's connection: repository ids with read or
// write. Kept in the account's Vault beside its other connectors; nothing here is secret.
import type { BotId } from "../identity";
import { REPOS_PER_CONNECTION, type GithubRepo, type GithubScope, type InstalledRepo } from "./github";

export const GITHUB_SCHEMA = [
  "CREATE TABLE IF NOT EXISTS github_links (installation INTEGER PRIMARY KEY, label TEXT NOT NULL, created_at INTEGER NOT NULL)",
  // 10a made the table without it; the installer's login tells the owner's own actions on GitHub from others'.
  "ALTER TABLE github_links ADD COLUMN installer TEXT",
  `CREATE TABLE IF NOT EXISTS github_connections (bot TEXT PRIMARY KEY, installation INTEGER NOT NULL, repos TEXT NOT NULL,
     created_at INTEGER NOT NULL)`,
  "CREATE TABLE IF NOT EXISTS github_identities (bot TEXT PRIMARY KEY, login TEXT NOT NULL COLLATE NOCASE)",
  "CREATE TABLE IF NOT EXISTS github_installers (installation INTEGER NOT NULL, login TEXT NOT NULL COLLATE NOCASE, PRIMARY KEY (installation, login))",
];

export interface GithubLinkView {
  installation: number;
  label: string;
  createdAt: number;
}

export interface GithubConnectionView extends GithubScope {
  label: string;
}

export type RepoPick = { id: number; access: "read" | "write" };

export class GithubStore {
  private readonly sql: SqlStorage;

  constructor(sql: SqlStorage) {
    this.sql = sql;
    const has = (table: string, column: string) => sql.exec(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = ?`, column).toArray().length > 0;
    for (const statement of GITHUB_SCHEMA) {
      if (statement.startsWith("ALTER") && has("github_links", "installer")) continue;
      sql.exec(statement);
    }
  }

  links(login: string | null = null): GithubLinkView[] {
    return this.sql
      .exec(`SELECT installation, label, created_at FROM github_links
             WHERE ? IS NULL OR installer = ? COLLATE NOCASE
                OR installation IN (SELECT installation FROM github_installers WHERE login = ?)
             ORDER BY created_at`, login, login, login)
      .toArray()
      .map((r) => ({ installation: Number(r.installation), label: String(r.label), createdAt: Number(r.created_at) }));
  }

  linked(installation: number): GithubLinkView | null {
    return this.links().find((l) => l.installation === installation) ?? null;
  }

  link(installation: number, label: string, installer: string, now: number): void {
    this.sql.exec(
      `INSERT INTO github_links (installation, label, installer, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (installation) DO UPDATE SET label = excluded.label, installer = COALESCE(installer, excluded.installer)`,
      installation, label, installer, now,
    );
    this.sql.exec("INSERT OR IGNORE INTO github_installers (installation, login) VALUES (?, ?)", installation, installer);
  }

  verified(installation: number, login: string): boolean {
    return this.installer(installation)?.toLowerCase() === login.toLowerCase() ||
      !!this.sql.exec("SELECT 1 FROM github_installers WHERE installation = ? AND login = ?", installation, login).toArray().length;
  }

  login(bot: BotId): string | null {
    return this.sql.exec<{ login: string | null }>(
      `SELECT login FROM github_identities WHERE bot = ?
       UNION ALL SELECT installer FROM github_connections JOIN github_links USING (installation) WHERE bot = ? LIMIT 1`,
      bot, bot,
    ).toArray()[0]?.login ?? null;
  }

  select(bot: BotId, login: string) {
    this.sql.exec("INSERT OR REPLACE INTO github_identities (bot, login) VALUES (?, ?)", bot, login);
  }

  installer(installation: number): string | null {
    return this.sql.exec<{ installer: string | null }>("SELECT installer FROM github_links WHERE installation = ?", installation).toArray()[0]?.installer ?? null;
  }

  /** Who installed `installation` for this account, and the bots whose connection includes repository `repoId`. */
  audience(installation: number, repoId: number): { installer: string | null; bots: BotId[] } {
    const installer = this.installer(installation);
    if (!installer) return { installer: null, bots: [] };
    const bots = this.sql
      .exec("SELECT bot, repos FROM github_connections WHERE installation = ?", installation)
      .toArray()
      .filter((r) => (JSON.parse(String(r.repos)) as GithubRepo[]).some((repo) => repo.id === repoId))
      .map((r) => String(r.bot) as BotId);
    return { installer, bots };
  }

  /** The bot's repositories: picks the installation really covers (by id, so the slug is GitHub's own), at most
   * REPOS_PER_CONNECTION, or why not. */
  attach(bot: BotId, installation: number, picks: RepoPick[], installed: InstalledRepo[], now: number): GithubConnectionView | { error: string } {
    const link = this.linked(installation);
    if (!link) return { error: "Connect that GitHub account first." };
    if (picks.length === 0) return { error: "Pick at least one repository." };
    if (picks.length > REPOS_PER_CONNECTION) return { error: `A bot can use at most ${REPOS_PER_CONNECTION} repositories.` };
    const repos: GithubRepo[] = [];
    for (const pick of picks) {
      const found = installed.find((r) => r.id === pick.id);
      if (!found) return { error: "One of those repositories is not in the installation any more. Reload and pick again." };
      if (pick.access === "write" && found.access !== "write") return { error: "You need push access to grant write access to this repository." };
      if (!repos.some((r) => r.id === found.id)) repos.push({ id: found.id, slug: found.slug, access: pick.access === "write" ? "write" : "read" });
    }
    this.sql.exec(
      "INSERT OR REPLACE INTO github_connections (bot, installation, repos, created_at) VALUES (?, ?, ?, ?)",
      bot, installation, JSON.stringify(repos), now,
    );
    return { installation, repos, label: link.label };
  }

  connection(bot: BotId): GithubConnectionView | null {
    const row = this.sql.exec("SELECT installation, repos FROM github_connections WHERE bot = ?", bot).toArray()[0];
    if (!row) return null;
    const installation = Number(row.installation);
    return { installation, repos: JSON.parse(String(row.repos)) as GithubRepo[], label: this.linked(installation)?.label ?? `installation ${installation}` };
  }

  detach(bot: BotId): void {
    this.sql.exec("DELETE FROM github_identities WHERE bot = ?", bot);
    this.sql.exec("DELETE FROM github_connections WHERE bot = ?", bot);
  }
}
