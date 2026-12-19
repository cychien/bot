// The bot's own `bucky` tools, as the Desk answers them: what it may see of its settings, and the words of a change it
// made. The change itself goes through `Versions.apply` like the info column's, so the two can never disagree.
import { type AutomationBody, type AutomationRun, describeRule, describeSchedule } from "./automations";
import { EVENT_KINDS } from "../../gateway/src/connector";
import { API_PROVIDERS } from "../../gateway/src/connectors/recipes";
import { abilityTitle, activeManifest } from "./abilities";
import type { AbilityBody, Item, Profile, Settings } from "./config";
import { BUCKY_TOOLS, type BuckyAnswer, type BuckyCall, type BuckyTool } from "./wire";

const KINDS: Item["kind"][] = ["profile", "skill", "memory", "automation", "ability"];
const DETAIL_LIMIT = 280;

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

export function parseBuckyCall(input: unknown): BuckyCall | null {
  if (!object(input)) return null;
  if (typeof input.id !== "string" || !input.id || input.id.length > 100) return null;
  if (input.turn !== null && (typeof input.turn !== "string" || !input.turn || input.turn.length > 200)) return null;
  if (!BUCKY_TOOLS.includes(input.tool as BuckyTool)) return null;
  return { id: input.id, turn: input.turn, tool: input.tool as BuckyTool, args: input.args ?? {} };
}

/** The request id that makes a retried call one change: the call's id within its turn. */
export async function requestOf(call: BuckyCall): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${call.turn}\n${call.id}`));
  return `b:${[...new Uint8Array(hash).slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** The change a `change_setting` or `undo_change` call asks for, unparsed: `parseChange` judges it. */
export function requestedChange(call: BuckyCall): unknown {
  const args = object(call.args) ? call.args : {};
  return call.tool === "undo_change" ? { op: "undo", id: args.change } : args.change;
}

export function connectorList(connections: Settings["connections"], key: unknown) {
  return (connections ?? []).filter((c) => key === null || key === c.id).map((c) => {
    const api = c.proposal;
    const operations: Record<string, string> = api ? API_PROVIDERS[api.provider].operations : {};
    const use = api ? "call_connector" : c.provider === "slack" ? "Create event triggers. Replies go to the originating thread." : c.provider === "github" ? "Use git and the scoped GitHub proxy." : "Find the enabled product's operations in tools.";
    return { kind: "connector", key: c.id, body: {
      provider: c.provider, label: c.label, enabled: c.enabled !== false, pending: !!c.pending, use,
      events: EVENT_KINDS.filter((e) => e.startsWith(c.provider + ".")),
      ...(api ? { operations: Object.fromEntries(api.operations.map((op) => [op, operations[op]])) } : {}),
    } };
  });
}

/** `list_settings`: the bot's settings, each in the shape `change_setting` takes. A skill shows its files' paths, and whole
 * when it is asked for by key. A routine carries when it runs next. */
export function listing(settings: Pick<Settings, "items" | "runs" | "connections">, args: unknown): BuckyAnswer {
  const a = object(args) ? args : {};
  const kind = a.kind ?? null;
  const key = a.key ?? null;
  const connectors = connectorList(settings.connections, key);
  if (kind === "connector") return { ok: true, text: JSON.stringify(connectors) };
  if (kind !== null && !KINDS.includes(kind as Item["kind"])) return { ok: false, text: `There is no kind ${JSON.stringify(kind)}. Use one of: ${KINDS.join(", ")}, connector.` };
  if (key !== null && typeof key !== "string") return { ok: false, text: "key is a text." };
  const items = settings.items.filter((item) => (kind === null || item.kind === kind) && (key === null || item.key === key));
  if (key !== null && items.length === 0 && !(kind === null && connectors.length)) return { ok: false, text: `There is no ${kind ?? "setting"} named ${key}.` };
  const shown = items.map((item) => {
    if (item.kind === "skill" && (key === null || item.body.enabled === false)) return { kind: item.kind, key: item.key, body: { ...(item.body.enabled === false ? { enabled: false } : {}), description: item.body.description, files: item.body.files.map((f) => ({ path: f.path })) } };
    if (item.kind === "ability") {
      const m = activeManifest(item.key, item.body);
      if (!m) return { kind: item.kind, key: item.key, body: { version: item.body.version, enabled: false } };
      if (key === null) return { ...item, summary: m.summary };
      const cards = Object.fromEntries(Object.entries(m.cards ?? {}).map(([id, card]) => [id, { title: card.title, data: card.data }]));
      return { ...item, summary: m.summary, cards, skills: m.skills, connectors: m.requires.connectors ?? [] };
    }
    if (item.kind === "automation") return { ...item, nextRun: nextRun(settings.runs, item.key) };
    return item;
  });
  return { ok: true, text: JSON.stringify(kind === null ? [...shown, ...connectors] : shown, null, 2) };
}

function nextRun(runs: AutomationRun[], id: string): string | null {
  const at = runs.find((r) => r.id === id)?.nextRunAt;
  return at == null ? null : new Date(at).toISOString();
}

/** One applied version beside the body it replaced. */
export interface Applied {
  id: number;
  kind: Item["kind"];
  key: string;
  body: unknown;
  before: unknown;
  undoes: number | null;
  /** Waiting for the owner's Allow. */
  pending: boolean;
}

/** A change in the owner's words: the card's title, and what it now says. */
export function summarize(v: Applied): { title: string; detail: string } {
  const verb = v.undoes !== null ? "Undid a change to" : v.body === null ? "Removed" : v.before === null && v.kind !== "profile" && v.kind !== "role" ? "Added" : "Changed";
  if (v.kind === "profile" && v.body) {
    const profile = v.body as Profile;
    if (profile.name === (v.before as Profile | null)?.name) return { title: `${verb} role`, detail: cut(profile.job) };
  }
  const title = (v.body ?? v.before) as { title?: string } | null;
  if (v.kind === "memory") return { title: `${verb} memory "${title?.title ?? v.key}"`, detail: v.body === null ? "" : detailOf(v.kind, v.body) };
  const rule = v.kind === "automation" && ((v.body ?? v.before) as AutomationBody | null)?.trigger.on === "event";
  const name = v.kind === "automation" ? `${rule ? "rule" : "routine"} "${title?.title ?? v.key}"` : v.kind === "skill" ? `skill ${v.key}` : v.kind === "ability" ? abilityTitle(v.key) : v.kind;
  return { title: `${verb} ${name}`, detail: v.body === null ? "" : detailOf(v.kind, v.body) };
}

function detailOf(kind: Item["kind"], body: unknown): string {
  if (kind === "automation") {
    const a = body as AutomationBody;
    const when = a.trigger.on === "schedule" ? `${describeSchedule(a.trigger.cron)}, ${a.trigger.timezone}` : describeRule(a.trigger);
    return `${when}${a.enabled ? "" : " · Paused"}\n${a.trigger.on === "event" && a.trigger.from !== "owner" ? a.prompt : cut(a.prompt)}`;
  }
  if (kind === "skill") return cut((body as { description: string }).description);
  if (kind === "ability") return `Version ${(body as AbilityBody).version}`;
  if (kind === "profile") {
    const p = body as Profile;
    return p.job ? cut(`${p.name} · ${p.job}`) : p.name;
  }
  return cut((body as { text: string }).text);
}

function cut(text: string): string {
  return text.length > DETAIL_LIMIT ? `${text.slice(0, DETAIL_LIMIT - 1).trimEnd()}…` : text;
}

/** What the bot is told once its change is applied. */
export function changedText(v: Applied, nextRunAt: number | null): string {
  if (v.pending) {
    return `Waiting for the owner: ${summarize(v).title} (change ${v.id}). It lets people other than the owner set you off, so it applies only once the owner taps Allow on its card in this chat. Tell the owner it is waiting.`;
  }
  const next = nextRunAt === null ? "" : ` It runs next at ${new Date(nextRunAt).toISOString()}.`;
  return `Done: ${summarize(v).title} (change ${v.id}). The owner sees it in this chat with an Undo.${next}`;
}
