import type { BotId, AccountId } from "../identity";
import type { Env } from "../env";
import { kek, seal, unseal } from "../seal";

import { authorize, selectBindings, credentialFields, decodeSecrets, suppliedSecrets, type ApiAccess, type ProgramKeys } from "./credentials";
import { requestFor, customResult } from "./custom";
import { apiRequest, apiResult } from "./request";
import { API_PROVIDERS, ID, builtIn, readAllowed, validRecipe, type ApiProvider, type ConnectorEdit, type Lent, type Outcome, type Recipe } from "./recipes";

export class ConnectorStore {
  constructor(private sql: SqlStorage, private env: Env) {
    sql.exec(`CREATE TABLE IF NOT EXISTS connector_access (
      bot TEXT NOT NULL, id TEXT NOT NULL, enabled INTEGER NOT NULL, recipe TEXT, sealed TEXT, PRIMARY KEY (bot, id))`);
  }

  private customEgress(): string | null {
    const { CUSTOM_CONNECTOR_EGRESS: mode, CONNECTOR_DEV_PORT: port, CONNECTOR_DEV_TOKEN: token } = this.env;
    if (mode === "public") return "public";
    if (mode === "development" && port && /^\d{1,5}$/.test(port) && token) return "http://127.0.0.1:" + port;
    return null;
  }

  clear(bot: BotId, id?: string): void {
    if (id === undefined) this.sql.exec("DELETE FROM connector_access WHERE bot = ?", bot);
    else this.sql.exec("DELETE FROM connector_access WHERE bot = ? AND id = ?", bot, id);
  }

  enabled(bot: BotId, id: string): boolean {
    return this.sql.exec("SELECT enabled FROM connector_access WHERE bot = ? AND id = ?", bot, id).toArray()[0]?.enabled !== 0;
  }

  async edit(account: AccountId, bot: BotId, id: string, edit: ConnectorEdit): Promise<{ ok: true } | { error: string }> {
    const invalid = { error: "Invalid connector settings." };
    if (!ID.test(id)) return invalid;
    if (edit.op === "toggle" && typeof edit.enabled === "boolean") {
      if (builtIn(id)) this.sql.exec("INSERT OR IGNORE INTO connector_access (bot, id, enabled) VALUES (?, ?, 1)", bot, id);
      if (!this.sql.exec("UPDATE connector_access SET enabled = ? WHERE bot = ? AND id = ?", edit.enabled ? 1 : 0, bot, id).rowsWritten) return invalid;
    } else if (edit.op === "remove" && !builtIn(id)) {
      this.clear(bot, id);
    } else if (edit.op === "connect" && !builtIn(id) && validRecipe(edit.recipe)) {
      const { provider, definition } = edit.recipe;
      if (definition && provider !== "env" && !this.customEgress()) return { error: "API access is unavailable on this Gateway." };
      const recipe = JSON.stringify(edit.recipe);
      const context = `${account}:connector:${bot}:${id}:`;
      const key = await kek(this.env);
      const before = this.sql.exec<{ recipe: string; sealed: string }>("SELECT recipe, sealed FROM connector_access WHERE bot = ? AND id = ?", bot, id).toArray()[0];
      let text: string;
      if (provider === "api" || provider === "env") {
        const access = definition;
        const fields = credentialFields(access);
        const supplied = suppliedSecrets(access, edit.secret);
        if (!supplied) return invalid;
        const old: Record<string, string> = {};
        if (edit.previous) {
          const previous = edit.previous;
          if ((previous.provider !== "api" && previous.provider !== "env") || !before || before.recipe !== JSON.stringify(previous) || !sameService(previous.definition, access)) return invalid;
          const prior = credentialFields(previous.definition);
          if (fields.some(f => prior.some(p => p.key === f.key && p.header.toLowerCase() !== f.header.toLowerCase()))) return invalid;
          Object.assign(old, decodeSecrets(previous.definition, await unseal(key, context + before.recipe, before.sealed)));
          if (recipe !== before.recipe && Object.keys(supplied).some(k => Object.hasOwn(old, k))) return invalid;
          if (recipe === before.recipe && !Object.keys(supplied).length) return invalid;
        }
        const merged = Object.fromEntries(fields.map(f => [f.key, supplied[f.key] ?? old[f.key]]));
        if (fields.some(f => !merged[f.key])) return { error: "Enter the missing credentials." };
        text = fields.length === 1 ? merged[fields[0]!.key]! : JSON.stringify(merged);
      } else {
        if (edit.previous || typeof edit.secret !== "string" || !/^[!-~]{8,4096}$/.test(edit.secret)) return invalid;
        text = edit.secret;
      }
      const sealed = await seal(key, context + recipe, text);
      const result = before
        ? this.sql.exec("UPDATE connector_access SET recipe = ?, sealed = ? WHERE bot = ? AND id = ? AND sealed = ?", recipe, sealed, bot, id, before.sealed)
        : this.sql.exec("INSERT OR IGNORE INTO connector_access (bot, id, enabled, recipe, sealed) VALUES (?, ?, 1, ?, ?)", bot, id, recipe, sealed);
      if (!result.rowsWritten) return { error: "This connection changed. Reopen it and try again." };
    } else return invalid;
    return { ok: true };
  }

  /** The variables that a program on the bot's own computer runs with. */
  async lend(account: AccountId, bot: BotId, id: string): Promise<Lent> {
    const row = this.sql.exec<{ enabled: number; recipe: string; sealed: string }>("SELECT enabled, recipe, sealed FROM connector_access WHERE bot = ? AND id = ? AND sealed IS NOT NULL", bot, id).toArray()[0];
    const recipe: Recipe | undefined = row && JSON.parse(row.recipe);
    if (!row || recipe?.provider !== "env") return { error: `No key for programs is named ${id}. Check list_settings with kind connector.` };
    if (!row.enabled) return { error: `The owner paused ${id}.` };
    return { env: decodeSecrets(recipe.definition, await unseal(await kek(this.env), `${account}:connector:${bot}:${id}:${row.recipe}`, row.sealed)) };
  }

  async call(account: AccountId, bot: BotId, id: string, operation: string, input: Record<string, unknown>, readRecipe?: Recipe): Promise<Outcome> {
    const refused = { error: "This connector or operation is unavailable. Check list_settings." };
    const row = this.sql.exec<{ recipe: string; sealed: string }>("SELECT recipe, sealed FROM connector_access WHERE bot = ? AND id = ? AND enabled = 1 AND sealed IS NOT NULL", bot, id).toArray()[0];
    if (!row) return refused;
    const r: Recipe = JSON.parse(row.recipe);
    if (!validRecipe(r) || r.provider === "env" || !r.operations.includes(operation)) return refused;
    if (readRecipe && (JSON.stringify(readRecipe) !== row.recipe || !readAllowed(r, operation, input))) return refused;
    const current = () => this.sql.exec("SELECT 1 FROM connector_access WHERE bot = ? AND id = ? AND enabled = 1 AND sealed = ?", bot, id, row.sealed).toArray().length > 0;
    const endpoint = r.definition ? null : endpointFor(r.provider, operation, input);
    const egress = this.customEgress();
    const route = r.provider === "custom" ? r.definition.routes[operation] : undefined;
    try {
      const { credentials, ...args } = input;
      const selected = r.definition && selectBindings(r.definition, r.provider === "api" ? credentials : undefined);
      if (r.definition && !selected) return { error: "Choose approved credential names with distinct headers. Check list_settings." };
      const request = r.provider === "api" ? apiRequest(r.definition.host, args)
        : r.provider === "custom" && route ? requestFor(r.definition, route, input) : null;
      if (!endpoint && !request) return { error: "Invalid arguments. Use the operation's named inputs only." };
      if (request && !egress) return refused;
      const secret = await unseal(await kek(this.env), `${account}:connector:${bot}:${id}:${row.recipe}`, row.sealed);
      if (!current()) return refused;
      if (r.definition && request && egress && selected) {
        const { headers, sensitive } = authorize(r.definition, selected, secret);
        if (request.body) headers.set("content-type", "application/json");
        if (egress !== "public") {
          headers.set("x-dev-target", request.url);
          headers.set("x-dev-token", this.env.CONNECTOR_DEV_TOKEN!);
        }
        const res = await fetch(egress === "public" ? request.url : egress, {
          method: request.method, headers, body: request.body, redirect: "manual", cache: "no-store", signal: AbortSignal.timeout(10000),
        });
        if (egress !== "public" && res.status === 502 && res.headers.get("x-bucky-connector-transport") === "unavailable") {
          return { error: "The development Gateway could not connect to the provider. Try again later." };
        }
        if (!res.ok) return turnedDown(res.status);
        const text = route ? await customResult(res, route, sensitive) : await apiResult(res, sensitive);
        if (!current()) return refused;
        return text ? { ok: true, text } : { error: "The response did not match the approved fields or safety limits." };
      }
      if (!endpoint) return refused;
      const auth = r.provider === "stripe" ? "Basic " + btoa(secret + ":") : "Bearer " + secret;
      const res = await fetch(endpoint.url, { headers: { authorization: auth }, redirect: "error", signal: AbortSignal.timeout(10000) });
      if (!res.ok) return turnedDown(res.status);
      const data = await res.json<Record<string, unknown>>();
      const rows = r.provider === "stripe" ? [data] : data.data;
      if (!Array.isArray(rows)) return { error: "Unexpected provider response." };
      const values = rows.slice(0, 100).map((row) => Object.fromEntries(endpoint.fields.flatMap<[string, unknown]>((field) => {
        const value = row[field];
        if (r.provider === "stripe" && Array.isArray(value)) return [[field, value.map(({ amount, currency }) => ({ amount: Number(amount), currency: String(currency) }))]];
        return typeof value === "string" || typeof value === "number" ? [[field, value]] : [];
      })));
      const text = JSON.stringify({ values, more: !!(data.paging as { next?: unknown })?.next || rows.length > 100 });
      if (text.length > 64000 || [secret, encodeURIComponent(secret), auth.split(" ")[1]!].some((s) => text.includes(s))) return { error: "The response cannot be displayed safely." };
      if (readRecipe && !current()) return refused;
      return { ok: true, text };
    } catch {
      return { error: "The connector returned no usable response." };
    }
  }
}

function sameService(a: ApiAccess | ProgramKeys, b: ApiAccess | ProgramKeys): boolean {
  return "vars" in a || "vars" in b ? JSON.stringify(a) === JSON.stringify(b) : a.host === b.host;
}

function turnedDown(status: number): { error: string } {
  const key = status === 401 || status === 403
    ? " If the saved key is the cause, call request_connector with the same id and replace:true to ask the owner for a new one."
    : "";
  return { error: `The provider returned HTTP ${status}.${key}` };
}

function endpointFor(provider: ApiProvider, operation: string, input: Record<string, unknown>) {
  const base = "https://" + API_PROVIDERS[provider].host;
  const keys = Object.keys(input);
  if (provider === "stripe") return operation !== "balance" || keys.length ? null : { url: base + "/v1/balance", fields: ["available", "pending"] };
  const root = base + "/v25.0/";
  const graph = (path: string, fields: string[], extra = "") => ({ url: root + path + "?limit=100&fields=" + fields.join(",") + extra, fields });
  if (operation === "accounts") return keys.length ? null : graph("me/adaccounts", ["account_id", "name", "currency"]);
  if (typeof input.account !== "string" || !/^\d{1,24}$/.test(input.account)) return null;
  const account = "act_" + input.account;
  if (operation === "campaigns") return keys.length !== 1 ? null : graph(account + "/campaigns", ["id", "name", "status"]);
  if (operation !== "insights" || keys.some((k) => k !== "account" && k !== "days") || (input.days !== 7 && input.days !== 30)) return null;
  return graph(account + "/insights", ["spend", "impressions", "clicks", "date_start", "date_stop"], "&date_preset=last_" + input.days + "d");
}
