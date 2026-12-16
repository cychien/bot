import { type Automation, type AutomationBody, type AutomationRun, automationProblems, nextDue } from "./automations";
import type { Applied } from "./bucky";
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
    const runs = this.sql.exec("SELECT id, next_due, last_run_at, tab FROM automations WHERE bot = ? ORDER BY id", scope).toArray().map((row): AutomationRun => ({
      id: String(row.id), nextRunAt: row.next_due === null ? null : Number(row.next_due), lastRunAt: row.last_run_at === null ? null : Number(row.last_run_at), tab: row.tab === null ? null : String(row.tab),
    }));
    return { scope, rev, synced: !project || !rev || project.synced_rev === rev, detail: project?.synced_detail as string ?? null, items, history, runs };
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
      if (change.op === "remove" && !latest?.body) return { error: kind === "automation" ? `There is no routine named ${key}.` : "Skill not found." };
      if (change.op === "put" && change.item.kind === "automation") {
        const others = Number(this.sql.exec("SELECT COUNT(*) AS n FROM automations WHERE bot = ? AND id != ?", scope, key).one().n);
        const problems = automationProblems({ id: key, ...change.item.body }, [], others);
        if (problems.length) return { error: problems.join(" ") };
      }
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
      if (kind === "automation") this.automationChanged(scope, key, body, at);
      if (kind === "profile" && body) {
        const { name, job } = JSON.parse(body);
        this.sql.exec("UPDATE projects SET label = ?, job = ? WHERE name = ?", name, job, scope);
      }
      this.sql.exec("UPDATE projects SET rev = ?, synced_detail = NULL WHERE name = ? OR ? = '*'", id, scope, scope);
      return { id, duplicate: false };
    });
  }

  /** One applied version beside the body it replaced. */
  applied(id: number): Applied | null {
    const row = this.sql.exec("SELECT scope, kind, key, version, body, undoes FROM config_versions WHERE id = ? AND state = 'applied'", id).toArray()[0];
    if (!row) return null;
    const before = this.sql.exec<Stored>(
      "SELECT body FROM config_versions WHERE scope = ? AND kind = ? AND key = ? AND state = 'applied' AND version < ? ORDER BY version DESC LIMIT 1",
      row.scope, row.kind, row.key, row.version,
    ).toArray()[0]?.body ?? null;
    const parse = (body: unknown) => (body === null ? null : JSON.parse(String(body)));
    return { id, kind: row.kind as Item["kind"], key: String(row.key), body: parse(row.body), before: parse(before), undoes: row.undoes === null ? null : Number(row.undoes) };
  }

  /** The live row follows the automation's current version: written with it, so the two never disagree. Running it
   * keeps its conversation and last run across edits. */
  private automationChanged(bot: string, id: string, body: string | null, at: number) {
    if (body === null) {
      this.sql.exec("DELETE FROM automations WHERE bot = ? AND id = ?", bot, id);
      return;
    }
    const automation: Automation = { id, ...(JSON.parse(body) as AutomationBody) };
    const trigger = automation.trigger;
    this.sql.exec(
      `INSERT INTO automations (id, bot, enabled, trigger_on, connection, event, body, next_due) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (bot, id) DO UPDATE SET enabled = excluded.enabled, trigger_on = excluded.trigger_on, connection = excluded.connection,
         event = excluded.event, body = excluded.body, next_due = excluded.next_due`,
      id, bot, automation.enabled ? 1 : 0, trigger.on, trigger.on === "event" ? trigger.connection : null, trigger.on === "event" ? trigger.event : null,
      JSON.stringify(automation), nextDue(bot, automation, at),
    );
  }
}
