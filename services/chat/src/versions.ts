import { type ComposerOffers, type SetupReport, type Installed, abilityViews, activeManifest, catalog, composerFor } from "./abilities";
import { type Automation, type AutomationBody, type AutomationRun, type BotConnection, automationProblems, needsOwner, nextDue } from "./automations";
import type { Applied } from "./bucky";
import { bundle, memoryContext, MEMORY_CONTEXT_LIMIT, parseChange, type Item, type Profile, type Settings, type Version } from "./config";

interface Stored extends Record<string, SqlStorageValue> {
  id: number;
  kind: Item["kind"];
  key: string;
  version: number;
  body: string | null;
}

/** What a change did: applied as version `id`, waiting for the owner, or nothing new (the same request again). */
export type ConfigOutcome = { id: number; duplicate: boolean; pending?: boolean; error?: undefined } | { error: string; id?: undefined; duplicate?: undefined; pending?: undefined };

export class Versions {
  private readonly sql: SqlStorage;
  private readonly storage: DurableObjectStorage;
  /** The bot's connections, as the Desk holds them. */
  private readonly connections: (bot: string) => BotConnection[];

  /** The connectors the account owner signed in to as themselves. */
  private readonly owner: () => string[];

  constructor(storage: DurableObjectStorage, connections: (bot: string) => BotConnection[] = () => [], owner: () => string[] = () => []) {
    this.storage = storage;
    this.sql = storage.sql;
    this.connections = connections;
    this.owner = owner;
  }

  sharedRev() {
    return this.sql.exec<{ rev: number }>("SELECT coalesce(max(id),0) AS rev FROM config_versions WHERE scope = '*' AND state = 'applied'").one().rev;
  }

  mergeRoles() {
    return this.storage.transactionSync(() => {
      this.sql.exec("UPDATE config_versions SET kind = 'role' WHERE scope = '*' AND kind = 'instructions'");
      const bots = this.sql.exec<{ name: string; label: string; job: string; created_at: number }>(
        `SELECT name, coalesce(label, name) AS label, coalesce(job, '') AS job, created_at FROM projects
         WHERE name IN (SELECT scope FROM config_versions WHERE kind IN ('soul', 'instructions') AND state = 'applied')`,
      ).toArray();
      const changed = new Map<string, number>();
      for (const bot of bots) {
        const initial = this.newest(bot.name, "profile", "", 1);
        let profile: Profile = initial?.body ? JSON.parse(initial.body) : { name: bot.label, job: bot.job };
        if (!initial) this.insertInitialProfile(bot.name, profile, bot.created_at);

        // Free the version numbers while replaying all three histories in order, keeping card and Undo IDs intact.
        this.sql.exec("UPDATE config_versions SET kind = 'old_profile' WHERE scope = ? AND kind = 'profile' AND version > 0", bot.name);
        const rows = this.sql.exec<{ id: number; kind: "old_profile" | "soul" | "instructions"; body: string | null }>(
          "SELECT id, kind, body FROM config_versions WHERE scope = ? AND kind IN ('old_profile', 'soul', 'instructions') AND state = 'applied' ORDER BY id", bot.name,
        ).toArray();
        const parts = { soul: "", instructions: "" };
        let job = profile.job;
        for (const [index, row] of rows.entries()) {
          if (row.kind === "old_profile") profile = JSON.parse(row.body!);
          else parts[row.kind] = row.body ? JSON.parse(row.body).text : "";
          const paragraphs = [profile.job, parts.soul, parts.instructions].map((part) => part.trim()).filter(Boolean);
          job = [...new Set(paragraphs)].join("\n\n");
          this.sql.exec("UPDATE config_versions SET kind = 'profile', version = ?, body = ? WHERE id = ?", index + 1, JSON.stringify({ name: profile.name, job }), row.id);
        }
        this.sql.exec(
          `UPDATE projects SET job = ?, rev = max(rev, settings_rev) + 1, settings_rev = max(rev, settings_rev) + 1,
           synced_detail = NULL WHERE name = ?`, job, bot.name,
        );
        changed.set(bot.name, rows.at(-1)!.id);
      }
      this.sql.exec("INSERT INTO settings (key, value) VALUES ('roles_merged', '1')");
      return changed;
    });
  }

  private insertInitialProfile(scope: string, profile: Profile, at: number) {
    this.sql.exec("INSERT INTO config_versions(scope, kind, key, version, body, author, state, at) VALUES (?, 'profile', '', 0, ?, 'initial', 'applied', ?)", scope, JSON.stringify(profile), at);
  }

  private snapshot(scope: string) {
    const project = this.sql.exec("SELECT label, job, rev, settings_rev, synced_rev, synced_detail FROM projects WHERE name = ?", scope).toArray()[0];
    if (scope !== "*" && !project) return null;
    const items = this.sql.exec<Stored>(
      `SELECT kind, key, body, max(version) FROM config_versions WHERE scope = ? AND state = 'applied'
       GROUP BY kind, key HAVING body IS NOT NULL ORDER BY kind, key`, scope,
    ).toArray().map(row => ({ kind: row.kind, key: row.key, body: JSON.parse(row.body!) } as Item));
    if (project && !items.some(item => item.kind === "profile")) {
      items.unshift({ kind: "profile", key: "", body: { name: String(project.label ?? scope), job: String(project.job ?? "") } });
    }
    return { project, items };
  }

  private runs(scope: string): AutomationRun[] {
    return this.sql.exec("SELECT id, next_due, last_run_at, tab FROM automations WHERE bot = ? ORDER BY id", scope).toArray().map((row): AutomationRun => ({
      id: String(row.id), nextRunAt: row.next_due === null ? null : Number(row.next_due), lastRunAt: row.last_run_at === null ? null : Number(row.last_run_at), tab: row.tab === null ? null : String(row.tab),
    }));
  }

  forAgent(bot: string) {
    const { items } = this.snapshot(bot)!;
    return { items, runs: this.runs(bot) };
  }

  settings(scope: string): Settings | null {
    const snapshot = this.snapshot(scope);
    if (!snapshot) return null;
    const { project, items } = snapshot;
    const runtimeRev = Math.max(Number(project?.rev ?? 0), this.sharedRev());
    const rev = Math.max(runtimeRev, Number(project?.settings_rev ?? 0));
    const history = this.sql.exec(
      `SELECT id, kind, key, version, body IS NULL AS removed, author, undoes, at, toggle,
         CASE WHEN kind = 'profile' THEN json_extract(body, '$.name') = (SELECT json_extract(p.body, '$.name') FROM config_versions p
           WHERE p.scope = v.scope AND p.kind = 'profile' AND p.key = '' AND p.version = v.version - 1) END AS role_only,
         CASE WHEN kind = 'memory' THEN json_extract(coalesce(body, (SELECT p.body FROM config_versions p
           WHERE p.scope = v.scope AND p.kind = 'memory' AND p.key = v.key AND p.version = v.version - 1)), '$.title') END AS memory_title,
         (SELECT json_extract(p.body, '$.trigger.on') FROM config_versions p WHERE p.scope = v.scope AND p.kind = v.kind AND p.key = v.key
            AND p.state = 'applied' AND p.body IS NOT NULL AND p.version <= v.version ORDER BY p.version DESC LIMIT 1) AS trigger_on,
         (SELECT p.body IS NOT NULL FROM config_versions p WHERE p.scope = v.scope AND p.kind = v.kind AND p.key = v.key
            AND p.state = 'applied' AND p.version < v.version ORDER BY p.version DESC LIMIT 1) AS existed
       FROM config_versions v WHERE scope = ? AND state = 'applied' AND version > 0 ORDER BY id DESC LIMIT 100`, scope,
    ).toArray().map((row): Version => ({
      id: Number(row.id), kind: row.kind as Item["kind"], key: String(row.key), version: Number(row.version), at: Number(row.at),
      removed: Boolean(row.removed), undoes: row.undoes === null ? null : Number(row.undoes), author: String(row.author),
      ...(row.toggle ? { toggle: JSON.parse(String(row.toggle)) } : {}),
      ...(row.role_only ? { roleOnly: true as const } : {}),
      ...(row.memory_title ? { memoryTitle: String(row.memory_title) } : {}),
      ...(row.trigger_on === "event" ? { rule: true as const } : {}),
      ...(!row.removed && !row.existed && row.kind !== "profile" && row.kind !== "role" ? { added: true as const } : {}),
      ...(row.existed && row.kind === "ability" && row.author === "bucky" ? { fixed: true as const } : {}),
    }));
    const runs = this.runs(scope);
    const installed = new Map(items.flatMap((item) => (item.kind === "ability" ? [[item.key, item.body] as const] : [])));
    const abilities = project && scope !== "*" ? { abilities: abilityViews(installed, this.connections(scope).filter((c) => c.enabled !== false).map((c) => c.provider), this.reports(scope), this.owner()) } : {};
    return { scope, rev, synced: !project || !runtimeRev || project.synced_rev === runtimeRev, detail: project?.synced_detail as string ?? null, items, history, runs, ...abilities };
  }

  bundle(bot: string) {
    const own = this.snapshot(bot);
    if (!own?.project) return null;
    return bundle(this.snapshot("*")!, { scope: bot, items: own.items, rev: Number(own.project.rev) });
  }

  apply(scope: string, request: string, input: unknown, author: string, base?: number): ConfigOutcome {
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
      if (change.op === "remove" && !latest?.body) {
        if (kind === "memory") return { error: "Memory not found." };
        if (kind === "ability") return { error: "This ability is not installed." };
        return { error: kind === "automation" ? `There is no routine named ${key}.` : "Skill not found." };
      }
      if (author === "bot" && latest?.body && JSON.parse(latest.body).enabled === false) return { error: "The owner must enable this first." };
      if (kind === "ability" && author === "bot" && !(change.op === "put" && latest?.body != null)) return { error: "Only the owner adds or removes abilities." };
      if (author === "bot" && change.op === "put" && change.item.kind === "ability" && change.item.body.enabled === false) return { error: "Only the owner can pause an ability." };
      if (change.op === "put" && change.item.kind === "automation") {
        const others = Number(this.sql.exec("SELECT COUNT(*) AS n FROM automations WHERE bot = ? AND id != ?", scope, key).one().n);
        const problems = automationProblems({ id: key, ...change.item.body }, this.connections(scope), others);
        if (problems.length) return { error: problems.join(" ") };
      }
      const at = Date.now();
      if (kind === "profile" && !latest) {
        const original = current.items.find(item => item.kind === "profile")!;
        this.insertInitialProfile(scope, original.body, at);
      }
      let body = change.op === "put" ? JSON.stringify(change.item.body) : null;
      if (change.op === "undo") {
        if (!latest || latest.id !== change.id || !latest.version) return { error: "Only the latest version of this setting can be undone." };
        body = this.sql.exec<Stored>(
          "SELECT body FROM config_versions WHERE scope = ? AND kind = ? AND key = ? AND state = 'applied' AND version < ? ORDER BY version DESC LIMIT 1",
          scope, kind, key, latest.version,
        ).toArray()[0]?.body ?? null;
        if (kind === "ability" && body !== null) {
          const restored = JSON.parse(body);
          const parsed = parseChange(scope, { op: "put", item: { kind, key, body: restored } });
          if (typeof parsed === "string") return { error: parsed };
          if (restored.version !== catalog().get(key)?.version) return { error: `${catalog().get(key)?.name ?? key} runs its newest version. Remove it to take it off.` };
        }
      }
      if (kind === "memory" && body !== null) {
        const next = current.items.filter((i) => i.kind !== "memory" || i.key !== key);
        next.push({ kind, key, body: JSON.parse(body) });
        if (memoryContext(next).length > MEMORY_CONTEXT_LIMIT) return { error: "Memory is full. Shorten or remove an existing memory first." };
      }
      const undoes = change.op === "undo" ? change.id : null;
      const review = kind === "automation" && needsOwner(automationOf(key, latest?.body ?? null), automationOf(key, body));
      if (author === "bot" && review) {
        const waiting = Number(this.sql.exec("SELECT COUNT(*) AS n FROM config_versions WHERE scope = ? AND kind = ? AND key = ? AND state != 'applied'", scope, kind, key).one().n);
        const id = this.sql.exec<{ id: number }>(
          `INSERT INTO config_versions(scope,kind,key,version,body,author,undoes,state,request,at)
           VALUES (?,?,?,?,?,?,?,'pending',?,?) RETURNING id`,
          scope, kind, key, -(waiting + 1), body, author, undoes, request, at,
        ).one().id;
        return { id, duplicate: false, pending: true };
      }
      const id = this.land(scope, kind, key, (latest?.version ?? 0) + 1, body, author, undoes, request, at);
      return { id, duplicate: false };
    });
  }

  retireInlineAbilities(at: number): void {
    this.storage.transactionSync(() => {
      const retired = this.sql.exec<{ scope: string; key: string; version: number; body: string }>(
        `SELECT scope, key, max(version) AS version, body FROM config_versions
         WHERE state = 'applied' AND kind = 'ability'
         GROUP BY scope, key HAVING json_type(body, '$.package') IS NOT NULL`,
      ).toArray();
      for (const { scope, key, version, body } of retired) {
        for (const item of JSON.parse(body).package?.items ?? []) {
          if (item.kind === "automation" && !this.newest(scope, "automation", item.key)?.body) this.automationChanged(scope, item.key, null, at);
        }
        this.land(scope, "ability", key, version + 1, null, "bucky", null, `retire:${scope}:${key}:${version}`, at);
      }
      this.sql.exec("UPDATE config_versions SET state = 'superseded' WHERE kind = 'ability' AND state = 'pending'");
      this.sql.exec("INSERT OR REPLACE INTO settings (key, value) VALUES ('catalog_only', '1')");
    });
  }

  /** What each ability's setup last found on the bot's machine. */
  reports(bot: string): Map<string, SetupReport> {
    return new Map(this.sql.exec<{ ability: string; report: string }>("SELECT ability, report FROM ability_setup WHERE bot = ?", bot).toArray().map((r) => [r.ability, JSON.parse(r.report) as SetupReport]));
  }

  installations(bot: string): ReadonlyMap<string, Installed> {
    const rows = this.sql.exec<{ key: string; body: string }>(
      `SELECT key, max(version), body FROM config_versions
       WHERE scope = ? AND state = 'applied' AND kind = 'ability'
       GROUP BY key HAVING body IS NOT NULL ORDER BY key`, bot,
    ).toArray();
    return new Map(rows.map(({ key, body }) => [key, JSON.parse(body) as Installed]));
  }

  abilities(bot: string): string[] {
    return [...this.installations(bot)].flatMap(([id, item]) => activeManifest(id, item) ? [id] : []);
  }

  composer(bot: string): ComposerOffers {
    return composerFor(this.installations(bot));
  }

  /** Lands a setting as Bucky with no check: Coding for bots made before abilities, and an installed ability moved to the
   * version the catalog now has. */
  give(scope: string, item: Item, at: number): void {
    this.storage.transactionSync(() => {
      const version = this.nextVersion(scope, item.kind, item.key);
      this.land(scope, item.kind, item.key, version, JSON.stringify(item.body), "bucky", null, `give:${scope}:${item.kind}:${item.key}:${version}`, at);
    });
  }

  takeBackShared(at: number): void {
    this.storage.transactionSync(() => {
      const gifts = this.sql.exec<Stored>(
        "SELECT * FROM config_versions WHERE scope = '*' AND author = 'bucky' AND state = 'applied' AND kind IN ('role', 'skill') AND body IS NOT NULL ORDER BY id",
      ).toArray();
      for (const gift of gifts) {
        const current = this.newest("*", gift.kind, gift.key)?.body;
        if (!current) continue;
        const body = gift.kind === "skill" ? (current === gift.body ? null : current) : this.roleWithout(gift, current);
        if (body === current) continue;
        const version = this.nextVersion("*", gift.kind, gift.key);
        this.land("*", gift.kind, gift.key, version, body, "bucky", null, `take:*:${gift.kind}:${gift.key}:${version}`, at);
      }
    });
  }

  private roleWithout(gift: Stored, current: string): string | null {
    const text = (body: string | null | undefined) => (body ? (JSON.parse(body) as { text: string }).text : "");
    const written = text(this.newest("*", gift.kind, gift.key, gift.version)?.body).trimEnd();
    const given = text(gift.body);
    const added = (written && given.startsWith(`${written}\n\n`) ? given.slice(written.length + 2) : given).trim();
    if (!text(current).includes(added)) return current;
    const kept = text(current).replace(added, "").replace(/\n{3,}/g, "\n\n").trim();
    return kept ? JSON.stringify({ text: `${kept}\n` }) : null;
  }

  /** The newest applied version of a setting, or the newest below version `below`. */
  private newest(scope: string, kind: Item["kind"], key: string, below = Number.MAX_SAFE_INTEGER): Stored | undefined {
    return this.sql.exec<Stored>(
      "SELECT * FROM config_versions WHERE scope = ? AND kind = ? AND key = ? AND state = 'applied' AND version < ? ORDER BY version DESC LIMIT 1",
      scope, kind, key, below,
    ).toArray()[0];
  }

  private nextVersion(scope: string, kind: Item["kind"], key: string): number {
    return Number(this.sql.exec("SELECT max(version) AS v FROM config_versions WHERE scope = ? AND kind = ? AND key = ?", scope, kind, key).one().v ?? 0) + 1;
  }

  /** The owner's Allow or Decline of a change the bot left waiting. Allow applies it on top of the setting as it is now,
   * checked again, because the bot's connections or other automations may have changed since. */
  settle(scope: string, id: number, allow: boolean): ConfigOutcome {
    return this.storage.transactionSync((): ConfigOutcome => {
      const row = this.sql.exec<Stored>("SELECT * FROM config_versions WHERE id = ? AND scope = ?", id, scope).toArray()[0];
      if (!row) return { error: "Change not found." };
      const state = String((row as Record<string, SqlStorageValue>).state);
      if (state === "applied" && allow) return { id, duplicate: true };
      if (state === "declined" && !allow) return { id, duplicate: true };
      if (state !== "pending") return { error: state === "superseded" ? "This setting changed again since, so this change no longer applies." : "This change was already decided." };
      if (!allow) {
        this.sql.exec("UPDATE config_versions SET state = 'declined' WHERE id = ?", id);
        return { id, duplicate: false };
      }
      if (row.kind !== "automation") return { error: "Only automations can be approved here." };
      const automation = automationOf(row.key, row.body);
      if (automation) {
        const others = Number(this.sql.exec("SELECT COUNT(*) AS n FROM automations WHERE bot = ? AND id != ?", scope, row.key).one().n);
        const problems = automationProblems(automation, this.connections(scope), others);
        if (problems.length) return { error: problems.join(" ") };
      }
      const latest = this.sql.exec("SELECT max(version) AS v FROM config_versions WHERE scope = ? AND kind = ? AND key = ? AND state = 'applied'", scope, row.kind, row.key).one().v;
      this.sql.exec("DELETE FROM config_versions WHERE id = ?", id);
      const r = row as Record<string, SqlStorageValue>;
      this.land(scope, row.kind, row.key, Number(latest ?? 0) + 1, row.body, String(r.author), r.undoes === null ? null : Number(r.undoes), String(r.request), Date.now(), id);
      return { id, duplicate: false };
    });
  }

  /** Append an applied version and make it live: the automation row, the profile's columns, and the bots' revision. A
   * change still waiting on the same setting no longer applies. */
  private land(scope: string, kind: Item["kind"], key: string, version: number, body: string | null, author: string, undoes: number | null, request: string, at: number, id?: number): number {
    const previous = version > 1 ? this.newest(scope, kind, key, version)?.body ?? null : null;
    const toggle = previous && body ? toggled(kind, key, JSON.parse(previous), JSON.parse(body)) : null;
    const landed = this.sql.exec<{ id: number }>(
      `INSERT INTO config_versions(id,scope,kind,key,version,body,author,undoes,state,request,at,toggle)
       VALUES (?,?,?,?,?,?,?,?,'applied',?,?,?) RETURNING id`,
      id ?? null, scope, kind, key, version, body, author, undoes, request, at, toggle ? JSON.stringify(toggle) : null,
    ).one().id;
    this.sql.exec("UPDATE config_versions SET state = 'superseded' WHERE scope = ? AND kind = ? AND key = ? AND state = 'pending'", scope, kind, key);
    if (kind === "automation") this.automationChanged(scope, key, body, at);
    if (kind === "ability") {
      if (!body || JSON.parse(body).enabled === false) this.sql.exec("DELETE FROM setup_asks WHERE bot = ? AND ability = ?", scope, key);
    }
    if (kind === "profile" && body) {
      const { name, job } = JSON.parse(body);
      this.sql.exec("UPDATE projects SET label = ?, job = ? WHERE name = ?", name, job, scope);
    }
    this.sql.exec("UPDATE projects SET settings_rev = max(settings_rev + 1, rev + 1, ?) WHERE name = ? OR ? = '*'", landed, scope, scope);
    if (kind !== "automation") this.sql.exec("UPDATE projects SET rev = settings_rev, synced_detail = NULL WHERE name = ? OR ? = '*'", scope, scope);
    return landed;
  }

  /** One version beside the body it replaces: for one applied, the version before it; for one waiting, the current. */
  applied(id: number): Applied | null {
    const row = this.sql.exec("SELECT scope, kind, key, version, body, undoes, state FROM config_versions WHERE id = ? AND state IN ('applied', 'pending')", id).toArray()[0];
    if (!row) return null;
    const pending = row.state === "pending";
    const before = this.sql.exec<Stored>(
      "SELECT body FROM config_versions WHERE scope = ? AND kind = ? AND key = ? AND state = 'applied' AND (? OR version < ?) ORDER BY version DESC LIMIT 1",
      row.scope, row.kind, row.key, pending ? 1 : 0, row.version,
    ).toArray()[0]?.body ?? null;
    const parse = (body: unknown) => (body === null ? null : JSON.parse(String(body)));
    return { id, kind: row.kind as Item["kind"], key: String(row.key), body: parse(row.body), before: parse(before), undoes: row.undoes === null ? null : Number(row.undoes), pending };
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

type ToggleBody = { enabled?: boolean; title?: string };

function toggled(kind: Item["kind"], key: string, before: ToggleBody, after: ToggleBody): Version["toggle"] | null {
  if ((before.enabled !== false) === (after.enabled !== false)) return null;
  return { name: kind === "ability" ? catalog().get(key)?.name ?? key : after.title ?? key, enabled: after.enabled !== false };
}

function automationOf(id: string, body: string | null): Automation | null {
  return body === null ? null : { id, ...(JSON.parse(body) as AutomationBody) };
}
