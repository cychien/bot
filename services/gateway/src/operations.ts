import type { MenuEntry } from "./contract";
import type { GoogleProduct } from "./connectors/google";

export type Task = Record<string, unknown>;
type Check = (value: unknown) => string | null;

interface Field {
  check: Check;
  required?: boolean;
}

export interface Target {
  path: string;
  body?: unknown;
  /** The upstream's method when it differs from the operation's (a search that takes a task but is a GET). */
  method?: "GET" | "POST";
}

export interface Operation {
  name: string;
  provider: GoogleProduct;
  method: "POST";
  summary: string;
  pricing: string;
  /** It reaches others in the owner's name, so a run that others set off asks the owner first. */
  acts?: true;
  fields: Record<string, Field>;
  price(task: Task): number;
  target(task: Task): Target;
}

const int =
  (min: number, max: number): Check =>
  (v) =>
    Number.isInteger(v) && (v as number) >= min && (v as number) <= max ? null : `an integer from ${min} to ${max}`;
const text =
  (max: number): Check =>
  (v) =>
    typeof v === "string" && v.length > 0 && v.length <= max ? null : `a string of 1 to ${max} characters`;
const oneOf =
  (...values: unknown[]): Check =>
  (v) =>
    values.includes(v) ? null : `one of ${values.join(", ")}`;
const free = { pricing: "free", price: () => 0 };

const emails: Check = (v) =>
  Array.isArray(v) && v.length > 0 && v.length <= 50 && v.every((e) => typeof e === "string" && /^[^\s@<>,"]+@[^\s@<>,"]+\.[^\s@<>,"]+$/.test(e))
    ? null
    : "a list of 1 to 50 email addresses";
const instant: Check = (v) =>
  typeof v === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(v) && !Number.isNaN(Date.parse(v)) ? null : "a time with its offset, such as 2026-12-17T09:00:00+08:00";
const id: Check = (v) => (typeof v === "string" && /^[A-Za-z0-9_@.-]{1,200}$/.test(v) ? null : "an id of letters, digits, _ @ . and -");
const query = (params: Record<string, unknown>) => {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) q.set(k, String(v));
  return q.toString();
};

const all: Operation[] = [
  {
    name: "gmail-search",
    provider: "gmail",
    method: "POST",
    summary: "Find mail in the connected Gmail with Gmail's own search (from:, subject:, newer_than:2d, is:unread): message and thread ids, newest first",
    fields: { q: { check: text(500) }, max_results: { check: int(1, 100) } },
    ...free,
    target: (task) => ({ method: "GET", path: `/users/me/messages?${query({ q: task.q, maxResults: task.max_results ?? 20 })}` }),
  },
  {
    name: "gmail-message",
    provider: "gmail",
    method: "POST",
    summary: "One mail from the connected Gmail: its headers and body (format full), or headers only (metadata)",
    fields: { id: { check: id, required: true }, format: { check: oneOf("full", "metadata") } },
    ...free,
    target: (task) => ({ method: "GET", path: `/users/me/messages/${task.id}?${query({ format: task.format ?? "full" })}` }),
  },
  {
    name: "gmail-send",
    provider: "gmail",
    method: "POST",
    summary: "Send a plain-text mail from the connected Gmail; with thread_id and in_reply_to (the Message-ID header), as a reply in that thread. Answers with its threadId. If anything is left to do once they answer, save a one-time trigger for that in this turn (search_context change_setting.trigger)",
    fields: {
      to: { check: emails, required: true },
      cc: { check: emails },
      subject: { check: text(500), required: true },
      text: { check: text(50_000), required: true },
      thread_id: { check: id },
      in_reply_to: { check: text(500) },
    },
    acts: true,
    ...free,
    target: (task) => ({ path: "/users/me/messages/send", body: { mail: task } }),
  },
  {
    name: "calendar-events",
    provider: "calendar",
    method: "POST",
    summary: "Events on the connected Google Calendar (the primary one unless calendar_id) between time_min and time_max (times with their offset), in start order",
    fields: { time_min: { check: instant }, time_max: { check: instant }, q: { check: text(500) }, max_results: { check: int(1, 250) }, calendar_id: { check: id } },
    ...free,
    target: (task) => ({
      method: "GET",
      path: `/calendars/${encodeURIComponent(String(task.calendar_id ?? "primary"))}/events?${query({ timeMin: task.time_min, timeMax: task.time_max, q: task.q, maxResults: task.max_results ?? 50, singleEvents: true, orderBy: "startTime" })}`,
    }),
  },
  {
    name: "drive-search",
    provider: "drive",
    method: "POST",
    summary: "Find files in the connected Google Drive with Drive's query language (name contains 'plan', mimeType = '...'): id, name, type, link, last change",
    fields: { q: { check: text(1000) }, max_results: { check: int(1, 100) } },
    ...free,
    target: (task) => ({ method: "GET", path: `/files?${query({ q: task.q, pageSize: task.max_results ?? 20, fields: "files(id,name,mimeType,modifiedTime,webViewLink)", orderBy: "modifiedTime desc" })}` }),
  },
  {
    name: "drive-read",
    provider: "drive",
    method: "POST",
    summary: "The text of a Google Doc (text/plain, the default), Sheet (text/csv, first sheet), or Slides (text/plain) in the connected Drive",
    fields: { id: { check: id, required: true }, mime_type: { check: oneOf("text/plain", "text/csv") } },
    ...free,
    target: (task) => ({ method: "GET", path: `/files/${task.id}/export?${query({ mimeType: task.mime_type ?? "text/plain" })}` }),
  },
];

export const OPERATIONS: ReadonlyMap<string, Operation> = new Map(all.map((op) => [op.name, op]));

export function validate(op: Operation, task: unknown): string[] {
  if (!task || typeof task !== "object" || Array.isArray(task)) return ["the body must be one task, a JSON object"];
  const given = task as Task;
  const problems = Object.keys(given)
    .filter((key) => !Object.hasOwn(op.fields, key))
    .map((key) => `${key}: not a field of ${op.name}`);
  for (const [key, field] of Object.entries(op.fields)) {
    if (!Object.hasOwn(given, key)) {
      if (field.required) problems.push(`${key}: required`);
      continue;
    }
    const problem = field.check(given[key]);
    if (problem) problems.push(`${key}: must be ${problem}`);
  }
  return problems;
}

export function menu() {
  return all.map(({ name, provider, method, summary, pricing, fields }) => ({
    name,
    provider,
    method,
    summary,
    pricing,
    fields: Object.fromEntries(Object.entries(fields).map(([k, f]) => [k, f.required ? "required" : "optional"])),
  }));
}

/** The menu as a bound Worker shows it to a model: each field with the sentence its check fails with as the
 * description ("an integer from 1 to 1000"), so the tools's input schemas are derived, never kept in sync by hand. */
export function described(): MenuEntry[] {
  return all.map(({ name, provider, method, summary, pricing, fields }) => ({
    name,
    provider,
    method,
    summary,
    pricing,
    params: Object.entries(fields).map(([field, f]) => ({ name: field, required: !!f.required, description: f.check(undefined) ?? "" })),
  }));
}
