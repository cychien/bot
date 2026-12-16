import { bundle, parseChange, type Item, type Settings, type Version } from "./config";

interface Stored extends Record<string, SqlStorageValue> {
  id: number;
  kind: Item["kind"];
  key: string;
  version: number;
  body: string | null;
}

export class Versions {
  private readonly sql: SqlStorage;

  constructor(private readonly storage: DurableObjectStorage) {
    this.sql = storage.sql;
  }

  sharedRev() {
    return this.sql.exec<{ rev: number }>("SELECT coalesce(max(id),0) AS rev FROM config_versions WHERE scope = '*' AND state = 'applied'").one().rev;
  }

  settings(scope: string): Settings | null {
    const project = this.sql.exec("SELECT label, job, rev, synced_rev, synced_detail FROM projects WHERE name = ?", scope).toArray()[0];
    if (scope !== "*" && !project) return null;
    const rev = project ? Math.max(Number(project.rev), this.sharedRev()) : this.sharedRev();
    const items = this.sql.exec<Stored>(
      `SELECT kind, key, body, max(version) FROM config_versions WHERE scope = ? AND state = 'applied'
       GROUP BY kind, key HAVING body IS NOT NULL ORDER BY kind, key`, scope,
    ).toArray().map(row => ({ kind: row.kind, key: row.key, body: JSON.parse(row.body!) } as Item));
    if (project && !items.some(item => item.kind === "profile")) {
      items.unshift({ kind: "profile", key: "", body: { name: String(project.label ?? scope), job: String(project.job ?? "") } });
    }
    const history = this.sql.exec(
      `SELECT id, kind, key, version, body IS NULL AS removed, author, undoes, at FROM config_versions
       WHERE scope = ? AND state = 'applied' AND version > 0 ORDER BY id DESC LIMIT 100`, scope,
    ).toArray().map((row): Version => ({
      id: Number(row.id), kind: row.kind as Item["kind"], key: String(row.key), version: Number(row.version), at: Number(row.at),
      removed: Boolean(row.removed), undoes: row.undoes === null ? null : Number(row.undoes), author: String(row.author),
    }));
    return { scope, rev, synced: !project || !rev || project.synced_rev === rev, detail: project?.synced_detail as string ?? null, items, history };
  }

  bundle(bot: string) {
    const own = this.settings(bot);
    return own && bundle(this.settings("*")!, own);
  }

  apply(scope: string, request: string, input: unknown, author: string, base?: number) {
    if (!request || request.length > 100) return { error: "Invalid request id." };
    const change = parseChange(scope, input);
    if (typeof change === "string") return { error: change };
    return this.storage.transactionSync(() => {
      const current = this.settings(scope);
      if (!current) return { error: "Bot not found." };
      const prior = this.sql.exec("SELECT id, scope FROM config_versions WHERE request = ?", request).toArray()[0];
      if (prior) return prior.scope === scope ? { id: Number(prior.id), duplicate: true } : { error: "Request id already used." };
      const target = change.op === "undo"
        ? this.sql.exec<Stored>("SELECT * FROM config_versions WHERE id = ? AND scope = ? AND state = 'applied'", change.id, scope).toArray()[0]
        : change.op === "put" ? change.item : change;
      if (!target) return { error: "Version not found." };
      const { kind, key } = target;
      const latest = this.sql.exec<Stored>(
        "SELECT * FROM config_versions WHERE scope = ? AND kind = ? AND key = ? AND state = 'applied' ORDER BY version DESC LIMIT 1",
        scope, kind, key,
      ).toArray()[0];
      if (change.op === "undo" && latest?.undoes === change.id) return { id: latest.id, duplicate: true };
      if (base !== undefined && base !== current.rev) return { error: "Settings changed on another device. Reload before saving." };
      if (change.op === "remove" && !latest?.body) return { error: "Skill not found." };
      const at = Date.now();
      if (kind === "profile" && !latest) {
        const original = current.items.find(item => item.kind === "profile")!;
        this.sql.exec("INSERT INTO config_versions(scope, kind, key, version, body, author, state, at) VALUES (?, 'profile', '', 0, ?, 'initial', 'applied', ?)", scope, JSON.stringify(original.body), at);
      }
      let body = change.op === "put" ? JSON.stringify(change.item.body) : null;
      if (change.op === "undo") {
        if (!latest || latest.id !== change.id || !latest.version) return { error: "Only the latest version of this setting can be undone." };
        body = this.sql.exec<Stored>(
          "SELECT body FROM config_versions WHERE scope = ? AND kind = ? AND key = ? AND state = 'applied' AND version < ? ORDER BY version DESC LIMIT 1",
          scope, kind, key, latest.version,
        ).toArray()[0]?.body ?? null;
      }
      const id = this.sql.exec<{ id: number }>(
        `INSERT INTO config_versions(scope,kind,key,version,body,author,undoes,state,request,at)
         VALUES (?,?,?,?,?,?,?,'applied',?,?) RETURNING id`,
        scope, kind, key, (latest?.version ?? 0) + 1, body, author, change.op === "undo" ? change.id : null, request, at,
      ).one().id;
      if (kind === "profile" && body) {
        const { name, job } = JSON.parse(body);
        this.sql.exec("UPDATE projects SET label = ?, job = ? WHERE name = ?", name, job, scope);
      }
      this.sql.exec("UPDATE projects SET rev = ?, synced_detail = NULL WHERE name = ? OR ? = '*'", id, scope, scope);
      return { id, duplicate: false };
    });
  }
}
