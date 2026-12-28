import { canonical } from "../../gateway/src/util";
import { type ComposerOffers, type SetupReport, type Installed, abilityViews, activeManifest, catalog, composerFor } from "./abilities";
import { type Automation, type AutomationBody, type AutomationRun, type BotConnection, actsBefore, automationProblems, inChat, nextDue, oneTime } from "./automations";
import { parseBotChange, type Applied, type Workplace } from "./bucky";
import { Dependencies, type Dependency, tracksDependencies } from "./dependencies";
import { type Skill, type SkillFile, frontmatter, parseSkill } from "./skill";
import { COMMAND_DESCRIPTION_LIMIT, cut } from "./wire";
import { bundle, memoryContext, MEMORY_CONTEXT_LIMIT, parseChange, type Item, type Memory, type Profile, type Settings, type Version } from "./config";

interface Stored extends Record<string, SqlStorageValue> {
  id: number;
  kind: Item["kind"];
  key: string;
  version: number;
  body: string | null;
  author: string;
  dependencies: string | null;
}

export type ConfigOutcome = { id: number; duplicate: boolean; unchanged?: true; error?: undefined } | { error: string; id?: undefined; duplicate?: undefined; unchanged?: undefined };
export type ConfigSource = "user" | "bot" | "ownerChat";

export class Versions {
  private readonly sql: SqlStorage;
  private readonly storage: DurableObjectStorage;
  /** The bot's connections, as the Desk holds them. */
  private readonly connections: (bot: string) => BotConnection[];

  /** The connectors the account owner signed in to as themselves. */
  private readonly owner: () => string[];
  private readonly timezone: () => string | null;

  constructor(storage: DurableObjectStorage, connections: (bot: string) => BotConnection[] = () => [], owner: () => string[] = () => [], timezone: () => string | null = () => null) {
    this.storage = storage;
    this.sql = storage.sql;
    this.connections = connections;
    this.owner = owner;
    this.timezone = timezone;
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

  private snapshot(scope: string, versioned = false) {
    const project = this.sql.exec("SELECT label, job, specialty, rev, settings_rev, synced_rev, synced_detail FROM projects WHERE name = ?", scope).toArray()[0];
    if (scope !== "*" && !project) return null;
    const items = this.sql.exec<Stored>(
      `SELECT kind, key, body, dependencies, max(version) AS version FROM config_versions WHERE scope = ? AND state = 'applied'
       GROUP BY kind, key HAVING body IS NOT NULL ORDER BY kind, key`, scope,
    ).toArray().map(row => ({
      kind: row.kind, key: row.key, body: JSON.parse(row.body!),
      ...(row.dependencies && { dependsOn: JSON.parse(row.dependencies) }),
      ...(versioned && tracksDependencies(row.kind) && { version: row.version }),
    } as Item));
    if (project && !items.some(item => item.kind === "profile")) {
      items.unshift({ kind: "profile", key: "", body: { name: String(project.label ?? scope), job: String(project.job ?? ""), ...(project.specialty && { specialty: String(project.specialty) }) } });
    }
    return { project, items };
  }

  private runs(scope: string): AutomationRun[] {
    return this.sql.exec<{ id: string; next_due: number | null; last_run_at: number | null; tab: string | null; chat: string | null; chat_title: string | null; checked_at: number | null; check_error: string | null; took: number | null }>(
      `SELECT a.id, iif(a.trigger_on = 'event', NULL, a.next_due) AS next_due, a.last_run_at, a.tab, c.id AS chat, c.title AS chat_title, a.checked_at, a.check_error,
         (SELECT avg(took) FROM (SELECT finished_at - started_at AS took FROM turns WHERE id > 'r:' || a.bot || ':' || a.id || ':' AND id < 'r:' || a.bot || ':' || a.id || ';'
            AND started_at IS NOT NULL AND finished_at IS NOT NULL ORDER BY id DESC LIMIT 5)) AS took
       FROM automations a LEFT JOIN tabs c ON c.id = json_extract(a.body, '$.chat') AND c.bot = a.bot WHERE a.bot = ? ORDER BY a.id`, scope,
    ).toArray().map((row): AutomationRun => ({
      id: row.id, nextRunAt: row.next_due, lastRunAt: row.last_run_at, tab: row.tab,
      ...(row.chat !== null && { chat: { tab: row.chat, title: row.chat_title ?? "" } }),
      ...(row.checked_at !== null && { check: { at: row.checked_at, error: row.check_error } }),
      ...(row.took !== null && { tookMs: Math.round(row.took) }),
    }));
  }

  skill(bot: string, key: string): Skill | undefined {
    const body = this.newest(bot, "skill", key)?.body ?? this.newest("*", "skill", key)?.body;
    return body ? JSON.parse(body) : undefined;
  }

  currentMemory(bot: string, key: string) {
    const row = this.newest(bot, "memory", key);
    if (!row) return null;
    const body: Memory | null = row.body === null ? null : JSON.parse(row.body);
    return { key, version: row.version, change: row.id, body };
  }

  forAgent(bot: string, includeShared = false) {
    const { items } = this.snapshot(bot, true)!;
    const shared = new Set<string>();
    if (includeShared) {
      const own = new Set(items.filter(i => i.kind === "skill").map(i => i.key));
      for (const item of this.snapshot("*")!.items) {
        if (item.kind !== "skill" || own.has(item.key) || item.body.enabled === false) continue;
        shared.add(item.key);
        items.push(item);
      }
    }
    return { items, shared, runs: this.runs(bot) };
  }

  settings(scope: string): Settings | null {
    const snapshot = this.snapshot(scope);
    if (!snapshot) return null;
    const { project, items } = snapshot;
    const runtimeRev = Math.max(Number(project?.rev ?? 0), this.sharedRev());
    const rev = Math.max(runtimeRev, Number(project?.settings_rev ?? 0));
    const history = this.sql.exec(
      `SELECT id, kind, key, version, body IS NULL AS removed, author, undoes, at, toggle,
         CASE WHEN kind = 'profile' THEN EXISTS (SELECT 1 FROM config_versions p
           WHERE p.scope = v.scope AND p.kind = 'profile' AND p.key = '' AND p.version = v.version - 1
             AND json_extract(p.body, '$.name') = json_extract(v.body, '$.name')
             AND coalesce(json_extract(p.body, '$.specialty'), '') = coalesce(json_extract(v.body, '$.specialty'), '')) END AS role_only,
         CASE WHEN kind IN ('memory', 'automation') THEN json_extract(coalesce(body, (SELECT p.body FROM config_versions p
           WHERE p.scope = v.scope AND p.kind = v.kind AND p.key = v.key AND p.state = 'applied' AND p.version < v.version ORDER BY p.version DESC LIMIT 1)), '$.title') END AS item_title,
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
      ...(row.kind === "memory" && row.item_title ? { memoryTitle: String(row.item_title) } : {}),
      ...(row.kind === "automation" && row.item_title ? { automationTitle: String(row.item_title) } : {}),
      ...(row.trigger_on === "event" ? { rule: true as const } : {}),
      ...(row.kind === "automation" && row.removed && row.author === "bucky" ? { ran: true as const } : {}),
      ...(!row.removed && !row.existed && row.kind !== "profile" && row.kind !== "role" ? { added: true as const } : {}),
      ...(row.existed && row.kind === "ability" && row.author === "bucky" ? { fixed: true as const } : {}),
    }));
    const runs = this.runs(scope);
    const installed = new Map(items.flatMap((item) => (item.kind === "ability" ? [[item.key, item.body] as const] : [])));
    const abilities = project && scope !== "*" ? { abilities: abilityViews(installed, this.connections(scope).filter((c) => c.enabled !== false).map((c) => c.provider), this.reports(scope), this.owner()) } : {};
    return { scope, rev, synced: !project || !runtimeRev || project.synced_rev === runtimeRev, detail: project?.synced_detail as string ?? null, items, history, runs, ...abilities };
  }

  bundle(bot: string, progressive = false) {
    const own = this.snapshot(bot);
    if (!own?.project) return null;
    return bundle(this.snapshot("*")!, { scope: bot, items: own.items, rev: Number(own.project.rev), unattended: this.unattended(bot) }, progressive);
  }

  apply(scope: string, request: string, input: unknown, source: ConfigSource, base?: number, workplace?: Workplace): ConfigOutcome {
    if (!request || request.length > 100) return { error: "Invalid request id." };
    const author = source === "user" ? "user" : "bot";
    return this.storage.transactionSync(() => {
      const current = this.settings(scope);
      if (!current) return { error: "Bot not found." };
      const prior = this.sql.exec("SELECT id, scope, state FROM config_versions WHERE request = ?", request).toArray()[0];
      if (prior) {
        if (prior.scope !== scope) return { error: "Request id already used." };
        if (prior.state !== "applied") return { error: "This change was never applied. Check the current settings and submit a new change." };
        return { id: Number(prior.id), duplicate: true };
      }
      const at = Date.now();
      const clock = { now: at, timezone: this.timezone() };
      const change = author === "bot" ? parseBotChange(scope, input, current.items, clock, workplace) : parseChange(scope, input, clock);
      if (typeof change === "string") return { error: change };
      const target = change.op === "undo"
        ? this.sql.exec<Stored>("SELECT * FROM config_versions WHERE id = ? AND scope = ? AND state = 'applied'", change.id, scope).toArray()[0]
        : change.op === "put" ? change.item : change;
      if (!target) return { error: "Version not found." };
      const { kind, key } = target;
      const latest = this.newest(scope, kind, key);
      if (change.op === "undo" && latest?.undoes === change.id) return { id: latest.id, duplicate: true };
      if (base !== undefined && base !== current.rev) return { error: "Settings changed on another device. Reload before saving." };
      if (author === "bot" && typeof input === "object" && input && "ifVersion" in input && input.ifVersion !== (latest?.body ? latest.version : null)) {
        return { error: "This setting changed. Check list_settings again and apply only the owner's requested changes." };
      }
      if (change.op === "remove" && !latest?.body) {
        if (kind === "memory") return { error: "Memory not found." };
        if (kind === "ability") return { error: "This ability is not installed." };
        return { error: kind === "automation" ? `There is no routine named ${key}.` : "Skill not found." };
      }
      if (author === "bot" && latest?.body && JSON.parse(latest.body).enabled === false) {
        const editable = source === "ownerChat" && (kind === "automation" || (kind === "skill" && change.op === "remove"));
        if (!editable) return { error: "The owner must enable this first." };
      }
      if (kind === "ability" && author === "bot" && !(change.op === "put" && latest?.body != null)) return { error: "Only the owner adds or removes abilities." };
      if (author === "bot" && change.op === "put" && change.item.kind === "ability" && change.item.body.enabled === false) return { error: "Only the owner can pause an ability." };
      if (author === "bot" && change.op === "put") {
        const item = change.item;
        const content = item.kind === "automation" ? [item.body.prompt, item.body.check ?? ""] : item.kind === "skill" ? item.body.files.map((f) => f.text) : [];
        if (content.some((text) => /sprite-env\s+connectors\b|fly\.io\/dashboard\/[^/\s]+\/sprites\/connectors\b/i.test(text))) {
          return { error: "Use Bucky Connections. Check list_settings with kind connector for this bot's setup URL." };
        }
        if (content.some((text) => /\/home\/sprite\/\.local\/share\//.test(text))) {
          return { error: "This path is local to one machine. Include scripts in the skill files, use relative paths and store records with bucky storage." };
        }
      }
      if (author === "bot" && change.op === "put" && change.item.kind === "automation") {
        const trigger = change.item.body.trigger;
        if (trigger.on === "event" && trigger.reply === undefined) {
          const previous = latest?.body ? automationOf(key, latest.body).trigger : undefined;
          if (previous?.on === "event" && previous.event === trigger.event && previous.connection === trigger.connection) {
            trigger.reply = previous.reply;
          } else if (trigger.event === "slack.message") {
            trigger.reply = "silent";
          }
        }
      }
      if (change.op === "put" && change.item.kind === "automation") {
        const next = change.item.body;
        const previous = latest?.body ? automationOf(key, latest.body) : undefined;
        if (next.conversation === "continue" && next.trigger.on === "schedule" && !oneTime(next.trigger) && !(previous?.conversation === "continue" && previous.trigger.on === "schedule")) {
          return { error: author === "bot" ? GROWS : "A recurring routine no longer keeps one conversation across its runs. Reload this page and save it again." };
        }
        next.acts ??= workplace?.asksFirst ? false : actsBefore(next, previous);
        if (inChat(next)) {
          const chat = next.chat ?? previous?.chat;
          if (chat) next.chat = chat;
          else if (next.conversation === "linked") next.conversation = "new";
        }
      }
      const profile = kind === "profile" ? current.items.find(item => item.kind === "profile")!.body : null;
      if (profile?.specialty && change.op === "put" && change.item.kind === "profile" && change.item.body.specialty === undefined) {
        change.item.body.specialty = profile.specialty;
      }
      let body = change.op === "put" ? JSON.stringify(change.item.body) : null;
      let dependencies = change.op === "put" ? latest?.dependencies ?? null : null;
      if (change.op === "put" && change.dependsOn) dependencies = change.dependsOn.length ? JSON.stringify(change.dependsOn) : null;
      if (change.op === "undo") {
        if (!latest || latest.id !== change.id || !latest.version) return { error: "Only the latest version of this setting can be undone." };
        const previous = this.newest(scope, kind, key, latest.version);
        body = previous?.body ?? null;
        dependencies = previous?.dependencies ?? null;
        if (kind === "ability" && body !== null) {
          const restored = JSON.parse(body);
          const parsed = parseChange(scope, { op: "put", item: { kind, key, body: restored } });
          if (typeof parsed === "string") return { error: parsed };
          if (restored.version !== catalog().get(key)?.version) return { error: `${catalog().get(key)?.name ?? key} runs its newest version. Remove it to take it off.` };
        }
      }
      if (profile) {
        const specialty = body ? JSON.parse(body).specialty : undefined;
        if (source !== "user" && (specialty ?? "") !== (profile.specialty ?? "")) {
          return { error: "Only the owner can change the specialty shared with other bots in Bot info." };
        }
        if (!latest) this.insertInitialProfile(scope, profile, at);
      }
      if (kind === "automation" && source === "bot") {
        const monitored = (value?: string | null) => value && automationOf(key, value).alert;
        const mends = workplace?.mends === key;
        if ((monitored(latest?.body) || monitored(body)) && !(mends && onlyCheckDiffers(latest?.body, body))) {
          return { error: mends ? "It has an alert, so this run may only replace its check. Keep everything else." : "Only the owner can set or change an alert in chat or Bot info." };
        }
      }
      if (kind === "automation" && source === "bot" && body !== null) {
        const before = latest?.body ? automationOf(key, latest.body) : null;
        if (automationOf(key, body).acts && !before?.acts) return { error: "Only the owner can agree to acts: true, in chat or Bot info. Save it without, and ask them." };
        if (workplace?.asksFirst && before && before.acts !== false && body !== latest!.body) return { error: `Others set this run off, so it cannot change "${before.title}", whose runs act without asking the owner. Ask them first.` };
      }
      const dependsOn: Dependency[] = dependencies ? JSON.parse(dependencies) : [];
      const connections = kind === "automation" || dependsOn.some(ref => ref.kind === "connector") ? this.connections(scope) : [];
      if (scope !== "*" && tracksDependencies(kind)) {
        if (body === null) {
          const problem = new Dependencies(current.items).removalProblem({ kind, key });
          if (problem) return { error: problem };
        } else {
          const others = current.items.filter(i => i.kind !== kind || i.key !== key);
          const next = { kind, key, body: JSON.parse(body), dependsOn } as Item;
          const problem = new Dependencies([...others, next]).updateProblem(next, new Set(connections.map(c => c.id)));
          if (problem) return { error: problem };
        }
      }
      if (kind === "automation" && body !== null) {
        const others = Number(this.sql.exec("SELECT COUNT(*) AS n FROM automations WHERE bot = ? AND id != ?", scope, key).one().n);
        const problems = automationProblems(automationOf(key, body), connections, others, at, latest?.body ? automationOf(key, latest.body).trigger : null);
        if (problems.length) return { error: problems.join(" ") };
      }
      if (kind === "memory" && body !== null) {
        const next = current.items.filter((i) => i.kind !== "memory" || i.key !== key);
        next.push({ kind, key, body: JSON.parse(body) });
        if (memoryContext(next).length > MEMORY_CONTEXT_LIMIT) return { error: "Memory is full. Shorten or remove an existing memory first." };
      }
      if (author === "bot" && change.op === "put" && latest?.body === body && latest.dependencies === dependencies) {
        return { id: latest.id, duplicate: true, unchanged: true };
      }
      const undoes = change.op === "undo" ? change.id : null;
      const id = this.land(scope, kind, key, (latest?.version ?? 0) + 1, body, author, undoes, request, at, dependencies);
      return { id, duplicate: false };
    });
  }

  retireRuleApprovals(): void {
    this.storage.transactionSync(() => {
      this.sql.exec(
        `UPDATE chat_messages SET card = json_set(card, '$.state', 'closed', '$.outcome', 'Superseded')
         WHERE card_id IN (SELECT 'v:' || id FROM config_versions WHERE kind = 'automation' AND state = 'pending')
         AND json_extract(card, '$.state') = 'open'`,
      );
      this.sql.exec("UPDATE config_versions SET state = 'superseded' WHERE kind = 'automation' AND state = 'pending'");
      this.sql.exec("INSERT OR REPLACE INTO settings (key, value) VALUES ('direct_rules', '1')");
    });
  }

  /** A check with no interpreter named was a bash script, and is JavaScript from now on. */
  nameInterpreters(): void {
    this.storage.transactionSync(() => {
      for (const [table, automations] of [["automations", ""], ["config_versions", "kind = 'automation' AND"]]) {
        const rows = this.sql.exec<{ row: number; body: string }>(`SELECT rowid AS row, body FROM ${table} WHERE ${automations} json_extract(body, '$.check') NOT LIKE '#!%'`).toArray();
        for (const { row, body } of rows) {
          const automation = JSON.parse(body) as AutomationBody;
          this.sql.exec(`UPDATE ${table} SET body = ? WHERE rowid = ?`, JSON.stringify({ ...automation, check: `#!/usr/bin/env bash\n${automation.check}` }), row);
        }
      }
      this.sql.exec("INSERT INTO settings (key, value) VALUES ('checks_in_cloud', '1')");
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

  private unattended(bot: string): boolean {
    return this.sql.exec("SELECT 1 FROM projects WHERE name = ? AND unattended = 1", bot).toArray().length > 0;
  }

  composer(bot: string): ComposerOffers {
    const offers = composerFor(this.installations(bot), this.unattended(bot));
    const skills = this.sql.exec<{ scope: string; key: string; body: string | null }>(
      `SELECT scope, key, body, max(version) FROM config_versions
       WHERE scope IN ('*', ?) AND kind = 'skill' AND state = 'applied'
       GROUP BY scope, key
       HAVING body IS NOT NULL OR id > coalesce((SELECT synced_rev FROM projects WHERE name = ?), 0)
       ORDER BY scope = '*' DESC`, bot, bot,
    );
    const descriptions = new Map<string, string | null>();
    const globalSkills = new Set<string>();
    for (const { scope, key, body } of skills) {
      if (body === null) {
        if (!descriptions.has(key)) descriptions.set(key, null);
        continue;
      }
      const skill: Skill = JSON.parse(body);
      const manifest = skill.files.find(file => file.path === "SKILL.md");
      const hidden = /^user-invocable:\s*false\s*$/m.test(frontmatter(manifest?.text ?? "") ?? "");
      const description = skill.enabled === false || hidden ? null : cut(skill.description, COMMAND_DESCRIPTION_LIMIT);
      descriptions.set(key, description);
      if (scope === "*" && description !== null) globalSkills.add(key);
      else globalSkills.delete(key);
    }
    if (descriptions.size) offers.skillDescriptions = Object.fromEntries(descriptions);
    if (globalSkills.size) offers.globalSkills = [...globalSkills];
    return offers;
  }

  syncSharedSkills(defaults: readonly { key: string; files: SkillFile[] }[], at: number): number | null {
    let latest = null;
    for (const { key, files } of defaults) {
      const current = this.newest("*", "skill", key);
      if (current && current.author !== "bucky") continue;
      const body = parseSkill(files);
      if (typeof body === "string") throw new Error(`Invalid built-in skill ${key}: ${body}`);
      if (current?.body !== JSON.stringify(body)) latest = this.give("*", { kind: "skill", key, body }, at);
    }
    return latest;
  }

  give(scope: string, item: Item, at: number): number {
    return this.storage.transactionSync(() => {
      const version = this.nextVersion(scope, item.kind, item.key);
      return this.land(scope, item.kind, item.key, version, JSON.stringify(item.body), "bucky", null, `give:${scope}:${item.kind}:${item.key}:${version}`, at);
    });
  }

  /** The version of an automation that applies now, or null once it is gone. */
  versionOf(bot: string, automation: string): number | null {
    const latest = this.newest(bot, "automation", automation);
    return latest?.body ? latest.version : null;
  }

  /** A one-time automation is done. */
  ran(bot: string, automation: string, at: number): void {
    const version = this.nextVersion(bot, "automation", automation);
    this.land(bot, "automation", automation, version, null, "bucky", null, `ran:${bot}:${automation}:${version}`, at);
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

  private land(scope: string, kind: Item["kind"], key: string, version: number, body: string | null, author: string, undoes: number | null, request: string, at: number, dependencies: string | null = null): number {
    const prior = version > 1 ? this.newest(scope, kind, key, version) : undefined;
    const previous = prior?.body ?? null;
    const linksOnly = prior && prior.body === body && prior.dependencies !== dependencies;
    const toggle = previous && body ? toggled(kind, key, JSON.parse(previous), JSON.parse(body)) : null;
    const landed = this.sql.exec<{ id: number }>(
      `INSERT INTO config_versions(scope,kind,key,version,body,author,undoes,state,request,at,toggle,dependencies)
       VALUES (?,?,?,?,?,?,?,'applied',?,?,?,?) RETURNING id`,
      scope, kind, key, version, body, author, undoes, request, at, toggle ? JSON.stringify(toggle) : null, dependencies,
    ).one().id;
    if (kind === "automation" && !linksOnly) this.automationChanged(scope, key, body, at);
    if (!linksOnly && (kind === "skill" || kind === "memory" || kind === "automation" || kind === "ability")) {
      this.sql.exec("DELETE FROM context_catalog WHERE bot = ? OR ? = '*'", scope, scope);
      this.sql.exec("DELETE FROM context_documents WHERE kind = ? AND key = ? AND (bot = ? OR ? = '*')", kind, key, scope, scope);
    }
    if (kind === "ability") {
      if (!body || JSON.parse(body).enabled === false) this.sql.exec("DELETE FROM setup_asks WHERE bot = ? AND ability = ?", scope, key);
    }
    if (kind === "profile" && body) {
      const { name, job, specialty } = JSON.parse(body);
      this.sql.exec("UPDATE projects SET label = ?, job = ?, specialty = ? WHERE name = ?", name, job, specialty || null, scope);
    }
    this.sql.exec("UPDATE projects SET settings_rev = max(settings_rev + 1, rev + 1, ?) WHERE name = ? OR ? = '*'", landed, scope, scope);
    if (kind !== "automation" && !linksOnly) this.sql.exec("UPDATE projects SET rev = settings_rev, synced_detail = NULL WHERE name = ? OR ? = '*'", scope, scope);
    return landed;
  }

  applied(id: number): Applied | null {
    const row = this.sql.exec<Stored>("SELECT * FROM config_versions WHERE id = ? AND state = 'applied'", id).toArray()[0];
    if (!row) return null;
    const before = this.newest(String(row.scope), row.kind, row.key, row.version)?.body ?? null;
    const parse = (body: unknown) => (body === null ? null : JSON.parse(String(body)));
    return { id, kind: row.kind as Item["kind"], key: String(row.key), body: parse(row.body), before: parse(before), undoes: row.undoes === null ? null : Number(row.undoes) };
  }

  /** The live row follows the automation's current version: written with it, so the two never disagree. Running it
   * keeps its conversation and last run across edits, and its check's state while the check stays as it is. Checks that
   * wait go on under the new version, unless it is paused, set for another time, or set off by something else now. */
  private automationChanged(bot: string, id: string, body: string | null, at: number) {
    if (body === null) {
      for (const [table, column] of [["automations", "id"], ["checks", "automation"]]) this.sql.exec(`DELETE FROM ${table} WHERE bot = ? AND ${column} = ?`, bot, id);
      return;
    }
    const automation: Automation = { id, ...(JSON.parse(body) as AutomationBody) };
    const trigger = automation.trigger;
    const event = trigger.on === "event";
    const over = !automation.enabled || trigger.on === "once";
    this.sql.exec("DELETE FROM checks WHERE bot = ? AND automation = ? AND (? OR (event IS NOT NULL) != ?)", bot, id, over ? 1 : 0, event ? 1 : 0);
    this.sql.exec("UPDATE checks SET sent = 0 WHERE bot = ? AND automation = ?", bot, id);
    const kept = (column: string) => `${column} = CASE WHEN json_extract(body, '$.check') IS json_extract(excluded.body, '$.check') THEN ${column} END`;
    this.sql.exec(
      `INSERT INTO automations (id, bot, enabled, trigger_on, connection, event, body, next_due) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (bot, id) DO UPDATE SET enabled = excluded.enabled, trigger_on = excluded.trigger_on, connection = excluded.connection,
         event = excluded.event, body = excluded.body, next_due = excluded.next_due,
         alert_state = CASE WHEN json_extract(automations.body, '$.alert') IS json_extract(excluded.body, '$.alert')
                            THEN automations.alert_state END,
         check_edition = check_edition + (json_extract(body, '$.check') IS NOT json_extract(excluded.body, '$.check')),
         ${["check_state", "checked_at", "check_error", "check_told_at"].map(kept).join(", ")}`,
      id, bot, automation.enabled ? 1 : 0, trigger.on, trigger.on === "event" ? trigger.connection : null, trigger.on === "event" ? trigger.event : null,
      JSON.stringify(automation), nextDue(bot, automation, at),
    );
  }
}

function onlyCheckDiffers(before: string | null | undefined, after: string | null): boolean {
  if (!before || !after) return false;
  const [a, b] = [before, after].map((body) => JSON.parse(body) as AutomationBody);
  return !!b!.check && canonical({ ...a, check: null }) === canonical({ ...b, check: null });
}

const GROWS = "A recurring routine cannot keep one conversation, which would grow with every run. Use conversation 'here' to start each run from this chat and post its result back, or 'new' for runs apart from it.";

type ToggleBody = { enabled?: boolean; title?: string };

function toggled(kind: Item["kind"], key: string, before: ToggleBody, after: ToggleBody): Version["toggle"] | null {
  if ((before.enabled !== false) === (after.enabled !== false)) return null;
  return { name: kind === "ability" ? catalog().get(key)?.name ?? key : after.title ?? key, enabled: after.enabled !== false };
}

function automationOf(id: string, body: string): Automation {
  return { id, ...(JSON.parse(body) as AutomationBody) };
}
