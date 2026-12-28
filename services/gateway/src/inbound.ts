// What reaches a bot at an address of its own: whatever any service posts to its URL. The gateway reads it into text and
// flat facts and hands it to the account's Desk, which owns the addresses and knows whose each one is. The address is
// all that tells a sender from a stranger, so what comes is never the owner's word.
import type { AddressKind, Arrival, Received } from "./connector";
import { accountExists } from "./directory";
import type { Env } from "./env";
import type { AccountId } from "./identity";
import { boundedBytes, plainText } from "./util";

const HOOK = /^\/hooks\/in\/(owner|a[a-z2-7]{15})\/([a-z2-7]{24})$/;
const HOOK_BYTES = 262_144;
const MOST_FIELDS = 100;
const LONGEST_FIELD = 300;
const LONGEST_PATH = 200;

export const isInboundHook = (path: string): boolean => HOOK.test(path);

/** A service's request to a bot's own URL. It is answered once the Desk has it, so that a sender that hears of a failure
 * sends it again. */
export async function inboundHook(request: Request, env: Env): Promise<Response> {
  const at = Date.now();
  const { pathname, searchParams } = new URL(request.url);
  const [, account, address] = HOOK.exec(pathname)!;
  const bytes = await boundedBytes(request.body, HOOK_BYTES);
  if (!bytes) return new Response(null, { status: 413 });
  const body = await readBody(bytes, request.headers.get("content-type") ?? "");
  const greeting = handshake(request, searchParams, body.value);
  if (!greeting && !["POST", "PUT", "PATCH"].includes(request.method)) return plainText("Services send their notifications to this address with POST.\n");
  const arrival = greeting ? null : { id: deliveryId(request.headers), from: null, text: body.text, fields: { ...marks(request.headers, searchParams), ...facts(body.value) }, at };
  const received = await deliver(env, account as AccountId, "webhook", address!, arrival, at);
  if (received === "unknown") return new Response(null, { status: 410 });
  if (received === "busy") return new Response(null, { status: 429, headers: { "retry-after": "60" } });
  if (received === null) return new Response(null, { status: 503, headers: { "retry-after": "30" } });
  return greeting ?? new Response(null, { status: 200 });
}

/** Null when it could not be handed over. */
export async function deliver(env: Env, account: AccountId, kind: AddressKind, address: string, arrival: Arrival | null, began: number): Promise<Received | null> {
  let received: Received | null = null;
  try {
    received = (await accountExists(env, account)) ? ((await env.NOTICES?.received?.(account, kind, address, arrival)) ?? null) : "unknown";
  } catch (error) {
    console.log(JSON.stringify({ "event.name": "gateway.inbound_failed", "gateway.kind": kind, message: String(error) }));
  }
  console.log(JSON.stringify({ "event.name": "gateway.inbound", "gateway.kind": kind, "gateway.handshake": arrival === null, "gateway.received": received, "gateway.ms": Date.now() - began }));
  return received;
}

interface Body {
  text: string;
  /** What the text says, when it is data. */
  value: unknown;
}

async function readBody(bytes: Uint8Array<ArrayBuffer>, type: string): Promise<Body> {
  if (/^multipart\/form-data/i.test(type)) {
    const form = await new Response(bytes, { headers: { "content-type": type } }).formData().catch(() => null);
    if (form) return readForm([...form].map(([name, value]) => [name, typeof value === "string" ? value : value.name]));
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return { text: `${bytes.length} bytes of ${type || "data"}`, value: null };
  }
  if (/^application\/x-www-form-urlencoded/i.test(type)) return readForm([...new URLSearchParams(text)]);
  return { text, value: parsed(text) };
}

/** Some services put their JSON in a form's `payload`. */
function readForm(entries: [string, string][]): Body {
  const payload = entries.find(([name]) => name === "payload")?.[1];
  const value = payload === undefined ? null : parsed(payload);
  if (value !== null) return { text: payload!, value };
  return { text: entries.map(([name, value]) => `${name}: ${value}`).join("\n"), value: Object.fromEntries(entries) };
}

function parsed(text: string): unknown {
  if (!/^\s*[{[]/.test(text)) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/** The single values in some JSON by their path, such as `data.object.status`, those nearest its top first. */
function facts(value: unknown): Record<string, string> {
  const fields: Record<string, string> = {};
  const queue: [string, unknown][] = [["", value]];
  let left = MOST_FIELDS;
  for (const [path, inner] of queue) {
    if (left === 0) break;
    if (inner !== null && typeof inner === "object") {
      for (const [key, next] of Object.entries(inner)) queue.push([path ? `${path}.${key}` : key, next]);
    } else if (path && path.length <= LONGEST_PATH && inner !== null && String(inner).length <= LONGEST_FIELD) {
      fields[path] = String(inner);
      left--;
    }
  }
  return fields;
}

const TELLING = /^(x|webhook|svix|ce)-/;
const PLUMBING = /^x-(forwarded|real-ip|amzn|b3|envoy|cloud-trace)|signature|hmac|secret|token|password|auth/;

/** What a service says of a notification beside its body: often only a header names the kind of event. */
function marks(headers: Headers, query: URLSearchParams): Record<string, string> {
  const told = [...headers].filter(([name]) => TELLING.test(name) && !PLUMBING.test(name)).map(([name, value]) => [`header.${name}`, value]);
  const asked = [...query].map(([name, value]) => [`query.${name}`, value]);
  return Object.fromEntries([...told, ...asked].filter(([, value]) => value!.length <= LONGEST_FIELD).slice(0, MOST_FIELDS));
}

/** Headers in which services repeat one id when they send a notification again. */
const DELIVERY_IDS = ["webhook-id", "svix-id", "ce-id", "idempotency-key", "x-github-delivery", "x-shopify-webhook-id", "x-atlassian-webhook-identifier"];

function deliveryId(headers: Headers): string {
  const said = DELIVERY_IDS.map((name) => headers.get(name)).find((id) => id !== null && /^[\w.:-]{1,100}$/.test(id));
  return said ?? crypto.randomUUID();
}

/** What a service wants to hear back before it sends anything, so that it knows the address is real: Meta, WebSub,
 * Microsoft Graph and Dropbox ask in the query, Asana in a header, Slack, monday.com and Lark in the body. */
function handshake(request: Request, query: URLSearchParams, value: unknown): Response | null {
  const asked = query.get("hub.challenge") ?? query.get("validationToken") ?? (request.method === "GET" ? query.get("challenge") : null);
  if (asked !== null) return plainText(asked);
  const secret = request.headers.get("x-hook-secret");
  if (secret !== null) return new Response(null, { status: 200, headers: { "x-hook-secret": secret } });
  const { type, challenge } = (value ?? {}) as { type?: unknown; challenge?: unknown };
  if (typeof challenge === "string" && (type === "url_verification" || Object.keys(value as object).length === 1)) return Response.json({ challenge });
  return null;
}
