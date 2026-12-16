import type { MenuEntry } from "./contract";
export type Task = Record<string, unknown>;
type Check = (value: unknown) => string | null;

interface Field {
  check: Check;
  required?: boolean;
}

export type Provider = "dataforseo" | "google" | WorkspaceProduct;
export type WorkspaceProduct = "gmail" | "calendar" | "drive";
export const WORKSPACE: readonly Provider[] = ["gmail", "calendar", "drive"];
export type GoogleApi = "search-console" | "url-inspection" | "google-ads" | WorkspaceProduct;

export interface Target {
  api: GoogleApi;
  path: string;
  body?: unknown;
  headers?: Record<string, string>;
  /** The upstream's method when it differs from the operation's (a search that takes a task but is a GET). */
  method?: "GET" | "POST";
}

export interface Operation {
  name: string;
  provider: Provider;
  method: "GET" | "POST";
  path: string;
  summary: string;
  pricing: string;
  fields: Record<string, Field>;
  price(task: Task): number;
  target?(task: Task): Target;
}

const LABS_TASK_USD = 0.012;
const LABS_ITEM_USD = 0.00012;
const ADS_VOLUME_TASK_USD = 0.09;
const SERP_PAGE_USD = 0.002;
const SEEDS_PER_TASK = 200;
const KEYWORDS_PER_TASK = 1000;
const LABS_MAX_LIMIT = 1000;
const SERP_MAX_DEPTH = 100;

const int =
  (min: number, max: number): Check =>
  (v) =>
    Number.isInteger(v) && (v as number) >= min && (v as number) <= max ? null : `an integer from ${min} to ${max}`;
const text =
  (max: number): Check =>
  (v) =>
    typeof v === "string" && v.length > 0 && v.length <= max ? null : `a string of 1 to ${max} characters`;
const keywords =
  (max: number): Check =>
  (v) =>
    Array.isArray(v) && v.length > 0 && v.length <= max && v.every((k) => typeof k === "string" && k.length > 0 && k.length <= 80)
      ? null
      : `a list of 1 to ${max} keywords of up to 80 characters each`;
const oneOf =
  (...values: unknown[]): Check =>
  (v) =>
    values.includes(v) ? null : `one of ${values.join(", ")}`;
const flag: Check = (v) => (typeof v === "boolean" ? null : "true or false");
const language: Check = (v) => (typeof v === "string" && /^[a-z]{2,3}([_-][A-Za-z]{2,4})?$/.test(v) ? null : "a language code such as en or zh-TW");
const rankFilters: Check = (v) =>
  Array.isArray(v) &&
  v.length === 1 &&
  Array.isArray(v[0]) &&
  v[0].length === 3 &&
  v[0][0] === "ranked_serp_element.serp_item.rank_group" &&
  v[0][1] === "<=" &&
  int(1, 100)(v[0][2]) === null
    ? null
    : 'one filter, ["ranked_serp_element.serp_item.rank_group", "<=", 1 to 100]';

const market = { location_code: { check: int(1, 99_999_999), required: true }, language_code: { check: language, required: true } };
const labsLimit = { limit: { check: int(1, LABS_MAX_LIMIT), required: true } };
const labsPrice = (task: Task) => LABS_TASK_USD + LABS_ITEM_USD * (task.limit as number);
const perKeyword = (task: Task) => LABS_TASK_USD + LABS_ITEM_USD * (task.keywords as unknown[]).length;
const labsPricing = `${LABS_TASK_USD} USD per task plus ${LABS_ITEM_USD} USD per item of limit`;

const dataforseo: Omit<Operation, "provider">[] = [
  {
    name: "keyword-ideas",
    method: "POST",
    path: "dataforseo_labs/google/keyword_ideas/live",
    summary: "Keyword ideas related to up to 200 seed keywords",
    pricing: labsPricing,
    fields: { ...market, ...labsLimit, keywords: { check: keywords(SEEDS_PER_TASK), required: true } },
    price: labsPrice,
  },
  {
    name: "keyword-suggestions",
    method: "POST",
    path: "dataforseo_labs/google/keyword_suggestions/live",
    summary: "Long-tail keywords that contain one seed keyword",
    pricing: labsPricing,
    fields: { ...market, ...labsLimit, keyword: { check: text(80), required: true } },
    price: labsPrice,
  },
  {
    name: "related-keywords",
    method: "POST",
    path: "dataforseo_labs/google/related_keywords/live",
    summary: "Keywords from the 'searches related to' graph of one seed keyword",
    pricing: labsPricing,
    fields: { ...market, ...labsLimit, keyword: { check: text(80), required: true }, depth: { check: int(0, 4) } },
    price: labsPrice,
  },
  {
    name: "ranked-keywords",
    method: "POST",
    path: "dataforseo_labs/google/ranked_keywords/live",
    summary: "Keywords a domain or page ranks for",
    pricing: labsPricing,
    fields: { ...market, ...labsLimit, target: { check: text(300), required: true }, tag: { check: text(200) }, filters: { check: rankFilters } },
    price: labsPrice,
  },
  {
    name: "serp-competitors",
    method: "POST",
    path: "dataforseo_labs/google/serp_competitors/live",
    summary: "Domains that rank for up to 200 keywords",
    pricing: labsPricing,
    fields: { ...market, ...labsLimit, keywords: { check: keywords(SEEDS_PER_TASK), required: true } },
    price: labsPrice,
  },
  {
    name: "search-volume",
    method: "POST",
    path: "keywords_data/google_ads/search_volume/live",
    summary: "Google Ads search volume for up to 1000 keywords",
    pricing: `${ADS_VOLUME_TASK_USD} USD per task`,
    fields: { ...market, keywords: { check: keywords(KEYWORDS_PER_TASK), required: true } },
    price: () => ADS_VOLUME_TASK_USD,
  },
  {
    name: "keyword-difficulty",
    method: "POST",
    path: "dataforseo_labs/google/bulk_keyword_difficulty/live",
    summary: "Keyword difficulty for up to 1000 keywords",
    pricing: `${LABS_TASK_USD} USD per task plus ${LABS_ITEM_USD} USD per keyword`,
    fields: { ...market, keywords: { check: keywords(KEYWORDS_PER_TASK), required: true } },
    price: perKeyword,
  },
  {
    name: "search-intent",
    method: "POST",
    path: "dataforseo_labs/google/search_intent/live",
    summary: "Search intent for up to 1000 keywords",
    pricing: `${LABS_TASK_USD} USD per task plus ${LABS_ITEM_USD} USD per keyword`,
    fields: { language_code: { check: language, required: true }, keywords: { check: keywords(KEYWORDS_PER_TASK), required: true } },
    price: perKeyword,
  },
  {
    name: "serp",
    method: "POST",
    path: "serp/google/organic/live/advanced",
    summary: "Google's organic results for one keyword",
    pricing: `${SERP_PAGE_USD} USD per 10 results of depth`,
    fields: {
      ...market,
      keyword: { check: text(200), required: true },
      depth: { check: int(10, SERP_MAX_DEPTH), required: true },
      device: { check: oneOf("desktop", "mobile") },
      resolve_goto_urls: { check: flag },
    },
    price: (task) => SERP_PAGE_USD * Math.ceil((task.depth as number) / 10),
  },
  {
    name: "user-data",
    method: "GET",
    path: "appendix/user_data",
    summary: "The account's balance and limits (free)",
    pricing: "free",
    fields: {},
    price: () => 0,
  },
  {
    name: "google-ads-languages",
    method: "GET",
    path: "keywords_data/google_ads/languages",
    summary: "The languages Google Ads data covers; answers only for a verified account (free)",
    pricing: "free",
    fields: {},
    price: () => 0,
  },
];

const customerId: Check = (v) => (typeof v === "string" && /^\d{3}-?\d{3}-?\d{4}$/.test(v) ? null : "a Google Ads customer id of 10 digits");
const objectOf =
  (...keys: string[]): Check =>
  (v) =>
    v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).every((k) => keys.includes(k)) && JSON.stringify(v).length <= 20_000
      ? null
      : `an object of up to 20000 characters with only these fields: ${keys.join(", ")}`;
const digits = (v: unknown) => String(v).replace(/-/g, "");
const customer = { customer_id: { check: customerId, required: true }, login_customer_id: { check: customerId } };
const asCustomer = (task: Task, suffix: string, body: unknown): Target => ({
  api: "google-ads",
  path: `/customers/${digits(task.customer_id)}${suffix}`,
  body,
  headers: task.login_customer_id ? { "login-customer-id": digits(task.login_customer_id) } : {},
});
const free = { pricing: "free", price: () => 0 };

const google: Omit<Operation, "provider">[] = [
  {
    name: "gsc-sites",
    method: "GET",
    path: "webmasters/v3/sites",
    summary: "The Search Console properties the connected Google user can read",
    fields: {},
    ...free,
    target: () => ({ api: "search-console", path: "/sites" }),
  },
  {
    name: "gsc-query",
    method: "POST",
    path: "webmasters/v3/sites/{site_url}/searchAnalytics/query",
    summary: "Search Console performance rows for one property: queries, pages, clicks, impressions, positions",
    fields: {
      site_url: { check: text(300), required: true },
      body: {
        check: objectOf("startDate", "endDate", "dimensions", "type", "searchType", "dataState", "rowLimit", "startRow", "dimensionFilterGroups", "aggregationType"),
        required: true,
      },
    },
    ...free,
    target: (task) => ({ api: "search-console", path: `/sites/${encodeURIComponent(String(task.site_url))}/searchAnalytics/query`, body: task.body }),
  },
  {
    name: "gsc-inspect",
    method: "POST",
    path: "searchconsole/v1/urlInspection/index:inspect",
    summary: "Search Console's index status of one URL",
    fields: { inspectionUrl: { check: text(2000), required: true }, siteUrl: { check: text(300), required: true }, languageCode: { check: language } },
    ...free,
    target: (task) => ({ api: "url-inspection", path: "", body: task }),
  },
  {
    name: "ads-customers",
    method: "GET",
    path: "googleads/customers:listAccessibleCustomers",
    summary: "The Google Ads accounts the connected Google user can open",
    fields: {},
    ...free,
    target: () => ({ api: "google-ads", path: "/customers:listAccessibleCustomers" }),
  },
  {
    name: "ads-search",
    method: "POST",
    path: "googleads/customers/{customer_id}/googleAds:search",
    summary: "A read-only Google Ads Query Language query of one account",
    fields: { ...customer, query: { check: text(4000), required: true } },
    ...free,
    target: (task) => asCustomer(task, "/googleAds:search", { query: task.query }),
  },
  {
    name: "ads-keyword-ideas",
    method: "POST",
    path: "googleads/customers/{customer_id}:generateKeywordIdeas",
    summary: "Keyword Planner ideas with their volume of record",
    fields: {
      ...customer,
      body: {
        check: objectOf(
          "language", "geoTargetConstants", "includeAdultKeywords", "keywordPlanNetwork", "keywordSeed", "urlSeed", "keywordAndUrlSeed",
          "siteSeed", "pageSize", "pageToken", "historicalMetricsOptions", "keywordAnnotation", "aggregateMetrics",
        ),
        required: true,
      },
    },
    ...free,
    target: (task) => asCustomer(task, ":generateKeywordIdeas", task.body),
  },
  {
    name: "ads-historical-metrics",
    method: "POST",
    path: "googleads/customers/{customer_id}:generateKeywordHistoricalMetrics",
    summary: "Keyword Planner's historical volume of given keywords",
    fields: {
      ...customer,
      body: {
        check: objectOf("keywords", "language", "geoTargetConstants", "includeAdultKeywords", "keywordPlanNetwork", "historicalMetricsOptions", "aggregateMetrics"),
        required: true,
      },
    },
    ...free,
    target: (task) => asCustomer(task, ":generateKeywordHistoricalMetrics", task.body),
  },
];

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

const workspace: Operation[] = [
  {
    name: "gmail-search",
    provider: "gmail",
    method: "POST",
    path: "gmail/v1/users/me/messages",
    summary: "Find mail in the connected Gmail with Gmail's own search (from:, subject:, newer_than:2d, is:unread): message and thread ids, newest first",
    fields: { q: { check: text(500) }, max_results: { check: int(1, 100) } },
    ...free,
    target: (task) => ({ api: "gmail", method: "GET", path: `/users/me/messages?${query({ q: task.q, maxResults: task.max_results ?? 20 })}` }),
  },
  {
    name: "gmail-message",
    provider: "gmail",
    method: "POST",
    path: "gmail/v1/users/me/messages/{id}",
    summary: "One mail from the connected Gmail: its headers and body (format full), or headers only (metadata)",
    fields: { id: { check: id, required: true }, format: { check: oneOf("full", "metadata") } },
    ...free,
    target: (task) => ({ api: "gmail", method: "GET", path: `/users/me/messages/${task.id}?${query({ format: task.format ?? "full" })}` }),
  },
  {
    name: "gmail-send",
    provider: "gmail",
    method: "POST",
    path: "gmail/v1/users/me/messages/send",
    summary: "Send a plain-text mail from the connected Gmail; with thread_id and in_reply_to (the Message-ID header), as a reply in that thread",
    fields: {
      to: { check: emails, required: true },
      cc: { check: emails },
      subject: { check: text(500), required: true },
      text: { check: text(50_000), required: true },
      thread_id: { check: id },
      in_reply_to: { check: text(500) },
    },
    ...free,
    target: (task) => ({ api: "gmail", path: "/users/me/messages/send", body: { mail: task } }),
  },
  {
    name: "calendar-events",
    provider: "calendar",
    method: "POST",
    path: "calendar/v3/calendars/{calendar_id}/events",
    summary: "Events on the connected Google Calendar (the primary one unless calendar_id) between time_min and time_max (times with their offset), in start order",
    fields: { time_min: { check: instant }, time_max: { check: instant }, q: { check: text(500) }, max_results: { check: int(1, 250) }, calendar_id: { check: id } },
    ...free,
    target: (task) => ({
      api: "calendar",
      method: "GET",
      path: `/calendars/${encodeURIComponent(String(task.calendar_id ?? "primary"))}/events?${query({ timeMin: task.time_min, timeMax: task.time_max, q: task.q, maxResults: task.max_results ?? 50, singleEvents: true, orderBy: "startTime" })}`,
    }),
  },
  {
    name: "drive-search",
    provider: "drive",
    method: "POST",
    path: "drive/v3/files",
    summary: "Find files in the connected Google Drive with Drive's query language (name contains 'plan', mimeType = '...'): id, name, type, link, last change",
    fields: { q: { check: text(1000) }, max_results: { check: int(1, 100) } },
    ...free,
    target: (task) => ({ api: "drive", method: "GET", path: `/files?${query({ q: task.q, pageSize: task.max_results ?? 20, fields: "files(id,name,mimeType,modifiedTime,webViewLink)", orderBy: "modifiedTime desc" })}` }),
  },
  {
    name: "drive-read",
    provider: "drive",
    method: "POST",
    path: "drive/v3/files/{id}/export",
    summary: "The text of a Google Doc (text/plain, the default), Sheet (text/csv, first sheet), or Slides (text/plain) in the connected Drive",
    fields: { id: { check: id, required: true }, mime_type: { check: oneOf("text/plain", "text/csv") } },
    ...free,
    target: (task) => ({ api: "drive", method: "GET", path: `/files/${task.id}/export?${query({ mimeType: task.mime_type ?? "text/plain" })}` }),
  },
];

const all: Operation[] = [
  ...dataforseo.map((op): Operation => ({ ...op, provider: "dataforseo" })),
  ...google.map((op): Operation => ({ ...op, provider: "google" })),
  ...workspace,
];

export const OPERATIONS: ReadonlyMap<string, Operation> = new Map(all.map((op) => [op.name, op]));

export function validate(op: Operation, task: unknown): string[] {
  if (op.method === "GET") {
    return task && typeof task === "object" ? Object.keys(task).map((key) => `${key}: not a field of ${op.name}, which takes none`) : [];
  }
  if (!task || typeof task !== "object" || Array.isArray(task)) return ["the body must be one task, a JSON object"];
  const given = task as Task;
  const problems = Object.keys(given)
    .filter((key) => !(key in op.fields))
    .map((key) => `${key}: not a field of ${op.name}`);
  for (const [key, field] of Object.entries(op.fields)) {
    if (!(key in given)) {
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
