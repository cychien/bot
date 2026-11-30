export type Task = Record<string, unknown>;
type Check = (value: unknown) => string | null;

interface Field {
  check: Check;
  required?: boolean;
}

export interface Operation {
  name: string;
  method: "GET" | "POST";
  path: string;
  summary: string;
  pricing: string;
  fields: Record<string, Field>;
  price(task: Task): number;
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

const all: Operation[] = [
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

export const OPERATIONS: ReadonlyMap<string, Operation> = new Map(all.map((op) => [op.name, op]));

export function validate(op: Operation, task: unknown): string[] {
  if (op.method === "GET") return [];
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
  return all.map(({ name, method, summary, pricing, fields }) => ({
    name,
    method,
    summary,
    pricing,
    fields: Object.fromEntries(Object.entries(fields).map(([k, f]) => [k, f.required ? "required" : "optional"])),
  }));
}
