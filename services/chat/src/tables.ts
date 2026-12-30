import { createMessageSearch } from "./messageSearch";
import { HAS_ATTACHMENTS, SHARED_ATTACHMENTS } from "./attachments";
import { NEEDS_OWNER } from "./clientwire";
import { SESSION_INDEXES } from "./sessions";

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS context_catalog (bot TEXT PRIMARY KEY, revision TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS context_documents (
    id INTEGER PRIMARY KEY AUTOINCREMENT, bot TEXT NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL,
    part INTEGER NOT NULL, title TEXT NOT NULL, content TEXT NOT NULL, vector BLOB, UNIQUE(bot,kind,key,part))`,
  `CREATE INDEX IF NOT EXISTS context_missing_kind ON context_documents(bot,kind,id) WHERE vector IS NULL`,
  `DROP INDEX IF EXISTS context_missing`,
  `CREATE TABLE IF NOT EXISTS bot_storage (bot TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
    version TEXT NOT NULL, PRIMARY KEY (bot, key))`,
  `CREATE TABLE IF NOT EXISTS ability_activity (bot TEXT NOT NULL, id TEXT NOT NULL, ability TEXT NOT NULL,
    text TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(bot, id))`,
  `CREATE INDEX IF NOT EXISTS recent_activity ON ability_activity(bot, at DESC)`,
  `CREATE TABLE IF NOT EXISTS config_versions (id INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, kind TEXT NOT NULL,
     key TEXT NOT NULL, version INTEGER NOT NULL, body TEXT, author TEXT NOT NULL, undoes INTEGER, state TEXT NOT NULL,
     request TEXT UNIQUE, at INTEGER NOT NULL, UNIQUE (scope, kind, key, version))`,
  `CREATE INDEX IF NOT EXISTS config_current ON config_versions (scope, kind, key, version DESC)`,
  // An approval the gateway holds that a bot's session asked for, so its decision reaches that session.
  `CREATE TABLE IF NOT EXISTS asks (id TEXT PRIMARY KEY, bot TEXT NOT NULL, session TEXT, message INTEGER, decided INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL)`,
  // What each ability's setup last found on a bot's machine (abilities.ts SetupReport), and a trigger waiting for its box.
  `CREATE TABLE IF NOT EXISTS ability_setup (bot TEXT NOT NULL, ability TEXT NOT NULL, report TEXT NOT NULL, at INTEGER NOT NULL,
     PRIMARY KEY (bot, ability))`,
  `CREATE TABLE IF NOT EXISTS setup_asks (bot TEXT NOT NULL, ability TEXT NOT NULL, target TEXT, run INTEGER NOT NULL, at INTEGER NOT NULL,
     PRIMARY KEY (bot, ability))`,
  `CREATE TABLE IF NOT EXISTS connections (bot TEXT NOT NULL, id TEXT NOT NULL, provider TEXT NOT NULL, label TEXT NOT NULL,
     can_ask TEXT NOT NULL DEFAULT '[]', ask_first INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL, PRIMARY KEY (bot, id))`,
  `CREATE TABLE IF NOT EXISTS automations (id TEXT NOT NULL, bot TEXT NOT NULL, enabled INTEGER NOT NULL, trigger_on TEXT NOT NULL,
     connection TEXT, event TEXT, body TEXT NOT NULL, next_due INTEGER, tab TEXT, last_run_at INTEGER, PRIMARY KEY (bot, id))`,
  `CREATE INDEX IF NOT EXISTS automations_due ON automations (next_due) WHERE next_due IS NOT NULL AND enabled = 1`,
  `CREATE INDEX IF NOT EXISTS automations_event ON automations (bot, connection, event) WHERE enabled = 1`,
  `CREATE TABLE IF NOT EXISTS harness_sessions (session TEXT NOT NULL, harness TEXT NOT NULL, generation INTEGER NOT NULL,
     through INTEGER NOT NULL, cursor TEXT, opened_at INTEGER NOT NULL, PRIMARY KEY (session, harness))`,
  `CREATE TABLE IF NOT EXISTS native_messages (session TEXT NOT NULL, harness TEXT NOT NULL, native TEXT NOT NULL,
     message INTEGER NOT NULL, PRIMARY KEY (session, harness, native))`,
  `CREATE TABLE IF NOT EXISTS outbox (turn TEXT PRIMARY KEY, bot TEXT NOT NULL, target TEXT NOT NULL, text TEXT NOT NULL,
     posted TEXT, handle TEXT, state TEXT NOT NULL, tries INTEGER NOT NULL DEFAULT 0, due INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS outbox_due ON outbox (due) WHERE state != 'settled'`,
  // The runs whose check the bot's machine has yet to answer (checks.ts), by the id of the turn each may become.
  `CREATE TABLE IF NOT EXISTS checks (id TEXT PRIMARY KEY, bot TEXT NOT NULL, automation TEXT NOT NULL, due INTEGER,
     missed INTEGER NOT NULL DEFAULT 0, event TEXT, standing TEXT, sent INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS checks_bot ON checks (bot, automation)`,
  // The worktrees on each bot's machine as its box last told of them (wire.ts WorktreeReport). `removing` from when the
  // owner deletes one until the box answers.
  `CREATE TABLE IF NOT EXISTS file_copies (bot TEXT NOT NULL, path TEXT NOT NULL, ref TEXT NOT NULL, current INTEGER NOT NULL, PRIMARY KEY (bot, path))`,
  `CREATE TABLE IF NOT EXISTS owner_uploads (
     id TEXT PRIMARY KEY, key TEXT NOT NULL UNIQUE, size INTEGER NOT NULL, mime TEXT NOT NULL,
     upload TEXT, parts TEXT NOT NULL DEFAULT '{}', state TEXT NOT NULL, at INTEGER NOT NULL, due INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS owner_uploads_due ON owner_uploads (due)`,
  `CREATE TABLE IF NOT EXISTS upload_requests (hour INTEGER PRIMARY KEY, writes INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS file_grants (turn TEXT PRIMARY KEY, bot TEXT NOT NULL, token TEXT NOT NULL UNIQUE, files TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS large_files (key TEXT PRIMARY KEY, size INTEGER NOT NULL, at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS worktrees (bot TEXT NOT NULL, id TEXT NOT NULL, report TEXT NOT NULL, removing INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (bot, id))`,
] as const;

const COLUMNS = [
  ["bot_storage", "vector", "BLOB"],
  ["config_versions", "toggle", "TEXT"],
  ["config_versions", "dependencies", "TEXT"],
  ["connections", "enabled", "INTEGER NOT NULL DEFAULT 1"],
  ["connections", "proposal", "TEXT"],
  ["connections", "expansion", "TEXT"],
  ["connections", "pending", "INTEGER NOT NULL DEFAULT 0"],
  ["projects", "specialty", "TEXT"],
  ["chat_messages", "mentions", "TEXT"],
  ["chat_messages", "task", "TEXT"],
  ["projects", "machine", "TEXT"],
  ["projects", "settings_rev", "INTEGER NOT NULL DEFAULT 0"],
  ["projects", "rev", "INTEGER NOT NULL DEFAULT 0"],
  ["projects", "synced_rev", "INTEGER"],
  ["projects", "synced_detail", "TEXT"],
  ["projects", "unattended", "INTEGER NOT NULL DEFAULT 0"],
  ["projects", "catalogs", "TEXT NOT NULL DEFAULT '{}'"],
  ["projects", "generation", "INTEGER"],
  ["projects", "held", "INTEGER NOT NULL DEFAULT 0"],
  ["projects", "box_busy", "TEXT"],
  ["projects", "report_seq", "INTEGER NOT NULL DEFAULT 0"],
  ["projects", "reported", "TEXT"],
  ["projects", "report_retry_at", "INTEGER"],
  ["projects", "fenced", "INTEGER NOT NULL DEFAULT 0"],
  ["projects", "standby", "TEXT"],
  ["projects", "wake", "TEXT"],
  ["projects", "answered_rings", "INTEGER NOT NULL DEFAULT 0"],
  ["projects", "lost_at", "INTEGER"],
  ["projects", "came_up", "INTEGER NOT NULL DEFAULT 1"],
  ["projects", "interacted_at", "INTEGER"],
  ["projects", "answered_at", "INTEGER"],
  ["projects", "opened_at", "INTEGER"],
  ["projects", "limited_until", "INTEGER"],
  ["projects", "position", "INTEGER"],
  ["projects", "pages_closed_at", "INTEGER"],
  ["projects", "alone_hours", "INTEGER"],
  ["projects", "fast_told_at", "INTEGER"],
  ["sessions", "harness", "TEXT NOT NULL DEFAULT 'claude'"],
  ["sessions", "context_seq", "INTEGER NOT NULL DEFAULT 0"],
  ["sessions", "writer", "TEXT NOT NULL DEFAULT 'chat'"],
  ["sessions", "writer_epoch", "INTEGER NOT NULL DEFAULT 0"],
  ["harness_sessions", "context_version", "INTEGER NOT NULL DEFAULT 0"],
  ["turns", "harness", "TEXT"],
  ["turns", "unattended", "TEXT"],
  ["turns", "asks_first", "INTEGER NOT NULL DEFAULT 0"],
  ["turns", "handoff_through", "INTEGER"],
  ["turns", "steer_target", "TEXT"],
  ["turns", "send_now", "INTEGER NOT NULL DEFAULT 0"],
  ["turns", "writer_epoch", "INTEGER"],
  ["turns", "info", "TEXT"],
  ["turns", "info_told", "INTEGER NOT NULL DEFAULT 0"],
  ["turns", "reply_to", "TEXT"],
  ["turns", "silent_completion", "INTEGER NOT NULL DEFAULT 0"],
  ["turns", "inbox", "INTEGER"],
  ["turns", "alert", "TEXT"],
  ["turns", "origin", "TEXT"],
  ["automations", "alert_state", "TEXT"],
  ["turns", "stalled", "TEXT"],
  ["turns", "stopping", "INTEGER NOT NULL DEFAULT 0"],
  ["turns", "retry_at", "INTEGER"],
  ["turns", "report_to", "TEXT"],
  ["outbox", "posted_at", "INTEGER"],
  ["tabs", "automation", "TEXT"],
  ["tabs", "listed", "INTEGER NOT NULL DEFAULT 1"],
  ["tabs", "away", "INTEGER NOT NULL DEFAULT 0"],
  ["tabs", "view", "TEXT NOT NULL DEFAULT 'chat'"],
  ["chat_messages", "context_seq", "INTEGER"],
  ["chat_messages", "via", "TEXT"],
  ["chat_messages", "inbox", "TEXT"],
  ["chat_messages", "inbox_read", "INTEGER NOT NULL DEFAULT 0"],
  ["chat_messages", "inbox_ref", "TEXT"],
  ["chat_messages", "run", "TEXT"],
  ["automations", "check_edition", "INTEGER NOT NULL DEFAULT 0"],
  ["automations", "check_state", "TEXT"],
  ["automations", "checked_at", "INTEGER"],
  ["automations", "check_error", "TEXT"],
  ["automations", "check_told_at", "INTEGER"],
  ["turns", "tell", "TEXT"],
  ["turns", "team", "TEXT"],
  ["turns", "others_at", "INTEGER"],
  ["tabs", "seen", "INTEGER"],
  ["push_subs", "session", "TEXT"],
  // The bundle ID of an app on an Apple device; a browser has none.
  ["push_subs", "topic", "TEXT"],
  // The last message of the chat that such apps were told of, until the owner saw it.
  ["tabs", "told", "INTEGER"],
  ["turns", "wait", "TEXT"],
  // A bot's own address (addresses.ts): what no one can guess of it, why the bot asked for it, how the owner enters it
  // at the service, and what came there last.
  ["connections", "address", "TEXT"],
  ["connections", "reason", "TEXT"],
  ["connections", "steps", "TEXT"],
  ["connections", "arrival", "TEXT"],
  // How it stands at its provider: whether the provider ended the access, and which of its events cannot come, with why.
  ["connections", "ended", "INTEGER NOT NULL DEFAULT 0"],
  ["connections", "missing", "TEXT"],
] as const;

const INDEXES = [
  "CREATE UNIQUE INDEX IF NOT EXISTS connections_address ON connections (address) WHERE address IS NOT NULL",
  "CREATE INDEX IF NOT EXISTS chat_files ON chat_messages(at) WHERE " + HAS_ATTACHMENTS,
  "CREATE INDEX IF NOT EXISTS chat_task_files ON chat_messages(bot) WHERE " + SHARED_ATTACHMENTS,
  "CREATE UNIQUE INDEX IF NOT EXISTS chat_task_tab ON chat_messages(json_extract(task, '$.tab')) WHERE task IS NOT NULL",
  "CREATE INDEX IF NOT EXISTS chat_task_parent ON chat_messages(turn) WHERE task IS NOT NULL",
  `CREATE INDEX IF NOT EXISTS chat_messages_inbox_by_id ON chat_messages (id) WHERE inbox IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS chat_messages_inbox_turn ON chat_messages (turn) WHERE inbox IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS chat_messages_unread ON chat_messages (bot) WHERE inbox IS NOT NULL AND inbox_read = 0`,
  `CREATE INDEX IF NOT EXISTS chat_messages_connection ON chat_messages (bot, inbox_ref) WHERE inbox = 'connection'`,
  `CREATE INDEX IF NOT EXISTS chat_messages_waiting ON chat_messages (tab) WHERE inbox IN ('question', 'approval')`,
  `CREATE INDEX IF NOT EXISTS chat_messages_blockers ON chat_messages (tab) WHERE ${NEEDS_OWNER}`,
  `CREATE INDEX IF NOT EXISTS sessions_terminal ON sessions (tab) WHERE writer = 'terminal'`,
  `CREATE INDEX IF NOT EXISTS chat_messages_automation ON chat_messages (bot, json_extract(card, '$.data.key')) WHERE card_id GLOB 'auto:*'`,
  ...SESSION_INDEXES,
  `CREATE INDEX IF NOT EXISTS chat_messages_context ON chat_messages (session, context_seq) WHERE context_seq IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS chat_messages_runs ON chat_messages (tab, id) WHERE run IS NOT NULL`,
] as const;

function counts(sql: SqlStorage) {
  return Object.fromEntries(["projects", "tabs", "sessions", "turns", "chat_messages"].map((table) =>
    [table, sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`).one().n],
  ));
}

/** An Inbox whose warnings needed the owner until they were read becomes one where only what blocks a bot does, until it
 * is resolved. What they saw under the old rules is over. */
function sortNeeds(sql: SqlStorage) {
  sql.exec(`UPDATE chat_messages SET inbox_read = 1
    WHERE inbox IS NOT NULL AND inbox_read = 0 AND id <= (SELECT seen FROM tabs WHERE tabs.id = chat_messages.tab)`);
  sql.exec("UPDATE chat_messages SET inbox = NULL WHERE inbox = 'native' AND inbox_read = 1");
  sql.exec(`UPDATE chat_messages AS m SET inbox = 'blocked' WHERE inbox = 'notice' AND (inbox_ref = 'paused'
    OR (EXISTS (SELECT 1 FROM turns WHERE turns.id = m.turn AND turns.unattended IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM chat_messages said WHERE said.tab = m.tab AND said.role = 'owner' AND said.id > m.id)))`);
  sql.exec("DROP INDEX chat_messages_needs");
}

/** Brings a Desk up to this schema on every start, so a table or column added here reaches objects made before it.
 * The first run also proves it kept every row, and records the counts. */
export function migrateDesk(sql: SqlStorage) {
  const first = sql.exec("SELECT 1 FROM settings WHERE key = 'bucky_schema_v1'").toArray().length === 0;
  const before = first ? counts(sql) : null;
  for (const statement of SCHEMA) sql.exec(statement);
  for (const [table, column, type] of COLUMNS) {
    const has = sql.exec(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = ?`, column).toArray().length;
    if (!has) sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }
  sql.exec(`UPDATE projects SET position = named.at FROM (SELECT name, row_number() OVER (ORDER BY name) AS at FROM projects) AS named
    WHERE projects.name = named.name AND NOT EXISTS (SELECT 1 FROM projects WHERE position IS NOT NULL)`);
  sql.exec("DROP INDEX IF EXISTS chat_messages_inbox");
  if (sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'chat_messages_needs'").toArray().length) sortNeeds(sql);
  sql.exec("DROP INDEX IF EXISTS chat_messages_listed");
  for (const statement of INDEXES) sql.exec(statement);
  createMessageSearch(sql);
  if (!before) return;
  const after = counts(sql);
  if (JSON.stringify(before) !== JSON.stringify(after)) throw new Error("Desk migration changed row counts");
  sql.exec("INSERT INTO settings (key, value) VALUES ('bucky_schema_v1', ?)", JSON.stringify({ before, after }));
  console.log(JSON.stringify({ event: "desk.migrated", before, after }));
}
