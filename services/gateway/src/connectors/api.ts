import type { BotId, AccountId } from "../identity";
import type { Env } from "../env";
import { kek, seal, unseal } from "../seal";

import { API_PROVIDERS, ID, builtIn, validRecipe, type ApiProvider, type ConnectorEdit, type Outcome, type Recipe } from "./recipes";

export class ConnectorStore {
  constructor(private sql: SqlStorage, private env: Env) {
    sql.exec(`CREATE TABLE IF NOT EXISTS connector_access (
      bot TEXT NOT NULL, id TEXT NOT NULL, enabled INTEGER NOT NULL, recipe TEXT, sealed TEXT, PRIMARY KEY (bot, id))`);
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
      if (typeof edit.secret !== "string" || !/^[!-~]{8,4096}$/.test(edit.secret)) return { error: "Enter a valid access token." };
      const recipe = JSON.stringify({ provider: edit.recipe.provider, operations: edit.recipe.operations });
      const sealed = await seal(await kek(this.env), `${account}:connector:${bot}:${id}:${recipe}`, edit.secret);
      this.sql.exec("INSERT OR REPLACE INTO connector_access VALUES (?, ?, 1, ?, ?)", bot, id, recipe, sealed);
    } else return invalid;
    return { ok: true };
  }

  async call(account: AccountId, bot: BotId, id: string, operation: string, input: Record<string, unknown>): Promise<Outcome> {
    const refused = { error: "This connector or operation is unavailable. Check list_settings." };
    const row = this.sql.exec<{ recipe: string; sealed: string }>("SELECT recipe, sealed FROM connector_access WHERE bot = ? AND id = ? AND enabled = 1 AND sealed IS NOT NULL", bot, id).toArray()[0];
    if (!row) return refused;
    const r: Recipe = JSON.parse(row.recipe);
    if (!validRecipe(r) || !r.operations.includes(operation)) return refused;
    const endpoint = endpointFor(r.provider, operation, input);
    if (!endpoint) return { error: "Invalid arguments. Use the operation's named inputs only." };
    try {
      const secret = await unseal(await kek(this.env), `${account}:connector:${bot}:${id}:${row.recipe}`, row.sealed);
      if (!this.sql.exec("SELECT 1 FROM connector_access WHERE bot = ? AND id = ? AND enabled = 1 AND sealed = ?", bot, id, row.sealed).toArray().length) return refused;
      const auth = r.provider === "stripe" ? "Basic " + btoa(secret + ":") : "Bearer " + secret;
      const res = await fetch(endpoint.url, { headers: { authorization: auth }, redirect: "error", signal: AbortSignal.timeout(10000) });
      if (!res.ok) return { error: `The provider returned HTTP ${res.status}. Check the connection and permissions.` };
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
      return { ok: true, text };
    } catch {
      return { error: "The connector returned no usable response." };
    }
  }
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
