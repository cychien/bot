// An account's GitHub links (installations it proved it can see) and each bot's connection: repository ids with read or
// write. Kept in the account's Vault beside its other connectors; nothing here is secret.
import type { BotId } from "../identity";
import { REPOS_PER_CONNECTION, type GithubRepo, type GithubScope, type InstalledRepo } from "./github";

export const GITHUB_SCHEMA = [
  "CREATE TABLE IF NOT EXISTS github_links (installation INTEGER PRIMARY KEY, label TEXT NOT NULL, created_at INTEGER NOT NULL)",
  `CREATE TABLE IF NOT EXISTS github_connections (bot TEXT PRIMARY KEY, installation INTEGER NOT NULL, repos TEXT NOT NULL,
     created_at INTEGER NOT NULL)`,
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
    for (const statement of GITHUB_SCHEMA) sql.exec(statement);
  }

  links(): GithubLinkView[] {
    return this.sql
      .exec("SELECT installation, label, created_at FROM github_links ORDER BY created_at")
      .toArray()
      .map((r) => ({ installation: Number(r.installation), label: String(r.label), createdAt: Number(r.created_at) }));
  }

  linked(installation: number): GithubLinkView | null {
    return this.links().find((l) => l.installation === installation) ?? null;
  }

  link(installation: number, label: string, now: number): void {
    this.sql.exec(
      "INSERT INTO github_links (installation, label, created_at) VALUES (?, ?, ?) ON CONFLICT (installation) DO UPDATE SET label = excluded.label",
      installation, label, now,
    );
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
    this.sql.exec("DELETE FROM github_connections WHERE bot = ?", bot);
  }
}
