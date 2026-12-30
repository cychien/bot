import { lexical } from "../../box/src/matching";
import { SEARCH_KINDS, TOOL_GUIDES, toolDefinitions, toolGuide, toolSchema } from "../../box/src/toolGuides";
import { activeManifest } from "./abilities";
import { WAYS } from "./addresses";
import { connectorList } from "./bucky";
import type { Item, Settings } from "./config";
import { ownerOnly } from "../../box/src/invocation";
import type { AddressKind } from "../../gateway/src/connector";
import type { MenuEntry } from "../../gateway/src/contract";
import { OperationCatalog, operationHit } from "./operationCatalog";
import type { BuckyAnswer } from "./wire";

type Kind = typeof SEARCH_KINDS[number];
const INDEXED = SEARCH_KINDS.filter(kind => kind !== "operation" && kind !== "storage" && kind !== "conversation");
type Document = { kind: Kind; key: string; title: string; content: string };
type Chunk = Document & { part: number };
type Pending = { id: number; key: string; title: string; content: string; version: string | null };
type Row = Document & { vector: ArrayBuffer | null };
type Search = { query: string; kind?: Kind; limit: number };
export type Embed = (texts: string[]) => Promise<number[][]>;
const MODEL = "@cf/baai/bge-m3";
const REVISION = MODEL + ":8";
const GATEWAY = "@gateway";
const unavailable = { ok: false, text: "Gateway operation catalog unavailable. Use tools.run with codemode.search or codemode.describe. Do not guess or execute a missing method." };
export const EXPIRED = { ok: false, text: "This turn is no longer active." };
export const BAD_SEARCH = { ok: false, text: "Use a query of 1-400 characters, an optional kind and a limit of 1-10." };
const BATCH = 16;
const CHUNK = 1200;
const capabilities = new Map([
  ["slack", "Monitor new channel posts, mentions and thread replies"],
  ["google", "Gmail inbox mail, Calendar meetings, Drive files"],
  ["github", "Track repository issues, code changes, pull requests, review approvals and merge status"],
  ...Object.entries(WAYS).map(([kind, { purpose }]): [string, string] => [kind, purpose]),
  ["api", "The owner's account on any other service, by API key or token: tasks, notes, tables, time tracking, orders, customers, analytics"],
  ["env", "The owner's account on a service that programs reach with a key: cloud platforms such as AWS, Google Cloud and Azure, databases, hosting, command-line tools, SDKs, signed requests"],
]);

export function connectionSources(bot: string, connections: Settings["connections"], waysIn: AddressKind[]) {
  return connectorList(connections, null, { bot, waysIn }).map(({ key, body: { label, provider, status, operations } }) => ({
    key, label, provider, status,
    capability: capabilities.get(provider) ?? Object.keys(operations ?? {}).join(", "),
  }));
}

export function parseSearch(args: unknown): Search | null {
  if (!args || typeof args !== "object" || Object.keys(args).some(k => !["query", "kind", "limit"].includes(k))) return null;
  const { query, kind, limit = 5 } = args as Search;
  if (typeof query !== "string" || !query.trim() || query.length > 400 || !Number.isInteger(limit) || limit < 1 || limit > 10) return null;
  if (kind !== undefined && !SEARCH_KINDS.includes(kind)) return null;
  return { query: query.trim(), kind, limit };
}

export function workersEmbed(ai: Ai): Embed {
  return async text => {
    const result = await ai.run(MODEL, { text, truncate_inputs: true }, { signal: AbortSignal.timeout(2500) });
    if (!("data" in result) || !Array.isArray(result.data)) throw new Error("Missing embeddings");
    return result.data;
  };
}

export function* documents(bot: string, items: Item[], shared: Set<string>, connections: Settings["connections"], waysIn: AddressKind[]): Generator<Document> {
  for (const { kind, key, body } of items) {
    if (kind === "memory") yield { kind, key, title: body.title, content: body.text };
    if (kind === "skill" && body.enabled !== false) {
      if (ownerOnly(body.files)) continue;
      const title = (shared.has(key) ? "Shared: " : "") + body.description;
      const content = body.files.map(f => f.path + "\n" + f.text).join("\n");
      yield { kind, key, title, content };
    }
    if (kind === "automation" && body.enabled) {
      const trigger = body.trigger;
      const when = trigger.on === "event" ? `trigger ${trigger.connection} ${trigger.event} ${trigger.place ?? ""}` : `routine ${trigger.on === "once" ? trigger.at : trigger.cron} ${trigger.timezone}`;
      yield { kind, key, title: body.title, content: when + "\n" + (body.prompt || body.check!) };
    }
    if (kind === "ability") {
      const manifest = activeManifest(key, body);
      if (manifest) yield { kind, key, title: manifest.name, content: [manifest.summary, manifest.description, ...Object.keys(manifest.cards ?? {})].join(" ") };
    }
  }
  for (const { key, body } of connectorList(connections, null, { bot, waysIn })) {
    const operations = Object.entries(body.operations ?? {}).map(([name, op]) => typeof op === "string" ? name + " " + op : name);
    const purpose = connections?.find(c => c.id === key)?.proposal?.reason;
    const capability = capabilities.get(body.provider);
    yield { kind: "connector", key, title: `${body.label} (${body.status})`, content: [body.provider, purpose, capability, body.use, ...body.events, ...operations].filter(Boolean).join(" ") };
  }
  for (const tool of toolDefinitions) {
    yield { kind: "tool", key: tool.name, title: tool.description, content: TOOL_GUIDES.get(tool.name)! };
  }
}

export function* chunks(documents: Iterable<Document>): Generator<Chunk> {
  for (const doc of documents) {
    const title = doc.title.slice(0, 240);
    const text = doc.title.length > title.length ? doc.title + "\n" + doc.content : doc.content;
    for (let start = 0, part = 0; ; start += CHUNK - 100, part++) {
      yield { kind: doc.kind, key: doc.key, title, content: text.slice(start, start + CHUNK), part };
      if (start + CHUNK >= text.length) break;
    }
  }
}

function unit(values: number[]): Float32Array<ArrayBuffer> {
  if (!Array.isArray(values) || !values.length || !values.every(Number.isFinite)) throw new Error("Malformed embedding");
  const length = Math.sqrt(values.reduce((sum, n) => sum + n * n, 0));
  if (!Number.isFinite(length) || !length) throw new Error("Empty embedding");
  return Float32Array.from(values, n => n / length);
}

export function rank(search: Search, rows: Iterable<Row>, query?: Float32Array) {
  const lexicalScore = lexical(search.query);
  const best = new Map<string, { score: number; hit: Omit<Document, "content"> & { excerpt?: string } }>();
  let missing = false;
  for (const { kind, key, title, content, vector } of rows) {
    const words = lexicalScore(key, title, content);
    let similarity = 0;
    if (query && vector && vector.byteLength === query.byteLength) {
      const embedding = new Float32Array(vector);
      for (let i = 0; i < query.length; i++) similarity += embedding[i]! * query[i]!;
    } else missing = true;
    if (!words && similarity < 0.4) continue;
    const score = (words >= 2 ? words : words * 0.32) + similarity;
    const id = kind + ":" + key;
    if ((best.get(id)?.score ?? -1) >= score) continue;
    const match = content.toLowerCase().indexOf(search.query.toLowerCase());
    const start = Math.max(0, match - 60);
    const excerpt = kind === "tool" || kind === "operation" ? undefined
      : kind === "skill" || (kind === "memory" && search.kind === "memory") ? content
      : (start ? "…" : "") + content.slice(start, start + 240) + (content.length > start + 240 ? "…" : "");
    best.set(id, { score, hit: { kind, key, title, excerpt } });
  }
  const top = [...best.values()].sort((a, b) => b.score - a.score || a.hit.key.localeCompare(b.hit.key));
  return {
    mode: !query ? "lexical" : missing ? "partial" : "hybrid",
    matches: top.slice(0, search.limit).map(({ hit }, index) => {
      if (hit.kind === "skill" && index > 0) return { kind: hit.kind, key: hit.key, title: hit.title };
      return hit;
    }),
    more: top.length > search.limit,
    ...(!query || missing ? { fallback: "Semantic coverage is incomplete. If needed, check list_settings by kind or list storage records before concluding." } : {}),
  };
}

function interleave(queues: Pending[][], limit: number): Pending[] {
  const batch: Pending[] = [];
  for (let i = 0; i < limit; i++) {
    const before = batch.length;
    for (const queue of queues) {
      if (queue[i]) batch.push(queue[i]);
      if (batch.length === limit) return batch;
    }
    if (batch.length === before) break;
  }
  return batch;
}

export class ContextIndex {
  private readonly building = new Set<string>();
  private readonly ctx: DurableObjectState;
  private readonly sql: SqlStorage;
  private readonly embed?: Embed;
  private readonly operations?: () => Promise<MenuEntry[]>;
  private menu?: OperationCatalog;
  private menuSignature?: string;
  private refreshing?: Promise<OperationCatalog | undefined>;

  constructor(ctx: DurableObjectState, embed?: Embed, operations?: () => Promise<MenuEntry[]>) {
    this.ctx = ctx;
    this.sql = ctx.storage.sql;
    this.embed = embed;
    this.operations = operations;
  }

  private async catalog() {
    if (!this.operations) return;
    if (this.refreshing) return this.refreshing;
    this.refreshing = this.loadCatalog(this.operations);
    try {
      return await this.refreshing;
    } finally {
      this.refreshing = undefined;
    }
  }

  private async loadCatalog(load: () => Promise<MenuEntry[]>) {
    try {
      const entries = await load();
      const signature = JSON.stringify(entries);
      if (signature !== this.menuSignature) {
        const menu = new OperationCatalog(entries);
        this.prepare(GATEWAY, () => menu.documents(), true);
        this.menuSignature = signature;
        this.menu = menu;
      }
      return this.menu;
    } catch {
      console.warn("context.operations_unavailable");
      return undefined;
    }
  }

  async listOperations(args: Record<string, unknown>, active: () => boolean): Promise<BuckyAnswer> {
    if (!active()) return EXPIRED;
    const menu = await this.catalog();
    if (!active()) return EXPIRED;
    return menu ? menu.list(args.key, args.after) : unavailable;
  }

  invalidate(bot: string, connector?: string) {
    this.sql.exec("DELETE FROM context_catalog WHERE bot = ?", bot);
    if (connector) this.sql.exec("DELETE FROM context_documents WHERE bot = ? AND kind = 'connector' AND key = ?", bot, connector);
    else this.sql.exec("DELETE FROM context_documents WHERE bot = ?", bot);
  }

  warm(bot: string, source: () => Iterable<Document>) {
    if (!this.embed) return;
    if (this.operations) {
      this.ctx.waitUntil(this.menu ? this.backfill(GATEWAY) : this.catalog().then(menu => menu && this.backfill(GATEWAY)));
    }
    this.ctx.waitUntil(Promise.resolve().then(() => {
      this.prepare(bot, source);
      return this.backfill(bot);
    }).catch(() => console.warn("context.warm_failed")));
  }

  private prepare(bot: string, source: () => Iterable<Document>, refresh = false) {
    const stamp = this.sql.exec("SELECT revision FROM context_catalog WHERE bot = ?", bot).toArray()[0];
    if (!refresh && stamp?.revision === REVISION) return;
    this.ctx.storage.transactionSync(() => {
      if (stamp && stamp.revision !== REVISION) this.sql.exec("DELETE FROM context_documents WHERE bot = ?", bot);
      const previous = new Set(this.sql.exec<{ id: number }>("SELECT id FROM context_documents WHERE bot = ?", bot).toArray().map(row => row.id));
      for (const { kind, key, title, part, content } of chunks(source())) {
        const existing = this.sql.exec<{ id: number }>(
          "SELECT id FROM context_documents WHERE bot = ? AND kind = ? AND key = ? AND part = ? AND title = ? AND content = ?",
          bot, kind, key, part, title, content,
        ).toArray()[0];
        if (existing) previous.delete(existing.id);
        else this.sql.exec("INSERT OR REPLACE INTO context_documents(bot,kind,key,part,title,content) VALUES (?,?,?,?,?,?)", bot, kind, key, part, title, content);
      }
      for (const id of previous) this.sql.exec("DELETE FROM context_documents WHERE id = ?", id);
      this.sql.exec("INSERT OR REPLACE INTO context_catalog (bot, revision) VALUES (?, ?)", bot, REVISION);
    });
  }

  private pending(bot: string, kind?: Kind, limit = BATCH): Pending[] {
    if (kind === "storage") {
      return this.sql.exec<Pending>("SELECT rowid AS id, key, '' AS title, substr(value,1,1200) AS content, version FROM bot_storage WHERE bot = ? AND vector IS NULL ORDER BY rowid DESC LIMIT ?", bot, limit).toArray();
    }
    if (!kind && bot !== GATEWAY) {
      const queues = INDEXED.map(k => this.pending(bot, k, limit));
      return interleave(queues, limit);
    }
    const select = "SELECT id, key, title, content, null AS version FROM context_documents WHERE bot = ? AND kind = ? AND vector IS NULL ORDER BY id ";
    const newest = this.sql.exec<Pending>(select + "DESC LIMIT ?", bot, kind ?? "operation", limit).toArray();
    if (newest.length < limit) return newest;
    // Include new edits immediately without starving the oldest unfinished documents.
    const oldest = this.sql.exec<Pending>(select + "ASC LIMIT ?", bot, kind ?? "operation", Math.floor(limit / 2)).toArray();
    return interleave([newest, oldest], limit);
  }

  private async fill(bot: string, batch: Pending[], query?: string) {
    const inputs = batch.map(doc => [doc.key, doc.title, doc.content].filter(Boolean).join("\n"));
    if (query) inputs.unshift(query);
    const vectors = (await this.embed!(inputs)).map(unit);
    if (inputs.length !== vectors.length || !vectors.every(v => v.length === vectors[0]?.length)) throw new Error("Partial embeddings");
    const result = query ? vectors.shift() : undefined;
    if (!batch.length) return result;
    this.ctx.storage.transactionSync(() => {
      batch.forEach(({ id, key, version }, i) => {
        const vector = vectors[i]!.buffer;
        if (version === null) this.sql.exec("UPDATE context_documents SET vector = ? WHERE bot = ? AND id = ? AND vector IS NULL", vector, bot, id);
        else this.sql.exec("UPDATE bot_storage SET vector = ? WHERE bot = ? AND key = ? AND version = ? AND vector IS NULL", vector, bot, key, version);
      });
    });
    return result;
  }

  private async backfill(bot: string, kind?: Kind) {
    const job = bot + (kind === "storage" ? ":storage" : ":settings");
    if (this.building.has(job)) return;
    this.building.add(job);
    try {
      const deadline = Date.now() + 20_000;
      for (let i = 0; i < 128 && Date.now() < deadline; i++) {
        const batch = this.pending(bot, kind === "storage" ? kind : undefined);
        if (!batch.length) break;
        await this.fill(bot, batch);
      }
    } catch {
      console.warn("context.backfill_failed");
    } finally {
      this.building.delete(job);
    }
  }

  async search(bot: string, args: unknown, source: () => Iterable<Document>, active: () => boolean): Promise<BuckyAnswer> {
    if (!active()) return EXPIRED;
    const search = parseSearch(args);
    if (!search) return BAD_SEARCH;
    const { query, kind } = search;
    const guide = toolGuide(query);
    if (guide && (!kind || kind === "tool")) {
      const tool = query.split(".")[0]!;
      return { ok: true, text: JSON.stringify({ tool, guide, ...toolSchema(tool) }) };
    }
    const operation = kind === "operation";
    const settings = !operation && kind !== "storage";
    if (settings) this.prepare(bot, source);
    const menu = this.operations && (operation || !kind) ? await this.catalog() : undefined;
    if (!active()) return EXPIRED;
    if (operation && !menu) return unavailable;
    const exact = menu?.exact(query);
    if (exact && (operation || query.includes("."))) {
      return { ok: true, text: JSON.stringify({ mode: "exact", matches: [operationHit(exact, true)], more: false }) };
    }
    const scope = operation ? GATEWAY : bot;
    let embedding;
    if (this.embed) {
      try {
        const busy = this.building.has(scope + (kind === "storage" ? ":storage" : ":settings"));
        const pending = busy ? [] : this.pending(scope, kind, (operation ? 2 : 1) * BATCH - 1);
        const extra = pending.splice(BATCH - 1);
        [embedding] = await Promise.all([
          this.fill(scope, pending, query),
          extra.length ? this.fill(scope, extra).catch(() => console.warn("context.backfill_failed")) : undefined,
        ]);
      } catch {
        console.warn("context.query_fallback");
      }
    }
    if (!active()) return EXPIRED;
    if (settings) this.prepare(bot, source);
    if (embedding) {
      this.ctx.waitUntil(this.backfill(scope, kind));
      if (menu && !operation) this.ctx.waitUntil(this.backfill(GATEWAY));
    }
    const rows = kind === "storage"
      ? this.sql.exec<Row>("SELECT 'storage' AS kind, key, '' AS title, value AS content, vector FROM bot_storage WHERE bot = ?", bot)
      : this.sql.exec<Row>("SELECT kind, key, title, content, vector FROM context_documents WHERE bot = ?" + (kind ? " AND kind = ?" : ""), scope, ...(kind ? [kind] : []));
    const result = rank(search, rows, embedding);
    if (kind === "tool" && result.matches.length) {
      const tool = result.matches[0]!.key;
      return { ok: true, text: JSON.stringify({ ...result, tool, ...toolSchema(tool) }) };
    }
    const current = menu && this.menu;
    if (current) {
      const ops = operation ? result : rank({ ...search, kind: "operation", limit: Math.min(2, search.limit) },
        this.sql.exec<Row>("SELECT kind, key, title, content, vector FROM context_documents WHERE bot = ?", GATEWAY), embedding);
      const hits = ops.matches.map(({ key }, i) => operationHit(current.entries.get(key)!, operation && i === 0));
      if (operation) return { ok: true, text: JSON.stringify({ ...result, matches: hits,
        ...((result.mode !== "hybrid" || !hits.length) && { fallback: "Use list_settings kind operation for the paged catalog or exact key. Code Mode also supports search and describe." }) }) };
      if (hits.length || ops.mode !== "hybrid") return { ok: true, text: JSON.stringify({ ...result, operations: hits, operationMode: ops.mode }) };
    }
    if (!result.matches.length && (kind === "ability" || kind === "skill" || kind === "memory")) {
      const other = kind === "skill" ? "ability" : "skill";
      const alternatives = this.sql.exec<Row>("SELECT kind, key, title, content, vector FROM context_documents WHERE bot = ? AND kind = ?", bot, other);
      const related = rank({ ...search, kind: other, limit: Math.min(search.limit, 3) }, alternatives, embedding).matches;
      const fallback = kind === "memory"
        ? "Facts can also appear in manuals. Read matching skill files with list_settings by key, or search across kinds before reporting a missing fact."
        : "Skills and abilities are separate. Check both with list_settings before ruling out a workflow.";
      return { ok: true, text: JSON.stringify({ ...result, related, fallback }) };
    }
    return { ok: true, text: JSON.stringify(result) };
  }
}
