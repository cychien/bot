import { RpcTarget, type WorkerEntrypoint } from "cloudflare:workers";
import { ownerOnly } from "../../box/src/invocation";
import { ID, readAllowed, type Proposal, type Recipe } from "../../gateway/src/connectors/recipes";
import type { AccountId, BotId } from "../../gateway/src/identity";
import type { ProgramPermit } from "../../gateway/src/meter";
import type { Skill } from "./skill";
import type { Env } from "./env";
import { storagePage } from "./storage";
import type { BuckyAnswer } from "./wire";

const CALLS = 16;
const PAGES = 32;
const TIMEOUT = 12_000;
const OUTPUT = 12_000;
const failed = "Batch failed. Check the function, await all reads and return compact JSON. Do not assume a complete result.";
const unavailable = "Connector unavailable or changed. Verify the current connection with list_settings.";
const expired = "This turn is no longer active.";
const invalid = "Use batch_read with one source and either code or skill and file. Check search_context for the guide.";
const fail = (text: string): BuckyAnswer => ({ ok: false, text });
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

type Runtime = { READ_LOADER?: WorkerLoader; GATEWAY: Pick<Env["GATEWAY"], "readConnector"> };

type Scope = {
  sql: SqlStorage;
  account: AccountId;
  bot: BotId;
  active: () => boolean;
  /** Counts a run in the isolate it names, or says why the account has no time left for it. */
  count: (isolate: string) => Promise<ProgramPermit | null>;
  skill: (key: string) => Skill | undefined;
  connector: (id: string) => Proposal | undefined;
};

function sourceCode(args: Record<string, unknown>, scope: Scope) {
  if (args.code !== undefined) return args.file === undefined && args.skill === undefined ? args.code : null;
  if (typeof args.skill !== "string" || typeof args.file !== "string" || !args.file.endsWith(".js")) return null;
  const skill = scope.skill(args.skill);
  if (!skill || skill.enabled === false || ownerOnly(skill.files)) return null;
  return skill.files.find(f => f.path === args.file)?.text;
}

function records(scope: Scope, prefix: string, after: unknown) {
  const items = [];
  let pages = 0;
  do {
    const page = storagePage(scope.sql, scope.bot, prefix, after);
    if (!page) return null;
    items.push(...page.items);
    pages++;
    after = page.next;
  } while (after && pages < PAGES);
  return { input: JSON.stringify(items), coverage: { rows: items.length, pages, next: after } };
}

// Only this method crosses the isolate boundary. All authority stays in the closure.
class Reader extends RpcTarget {
  readonly #read: (args: string) => Promise<string | null>;
  constructor(read: (args: string) => Promise<string | null>) {
    super();
    this.#read = read;
  }
  read(args: string) {
    return this.#read(args);
  }
}

declare class Program extends WorkerEntrypoint {
  run(source: string | Reader): Promise<string>;
}

const runner = `import { WorkerEntrypoint } from "cloudflare:workers";
import program from "./program.js";
export default class extends WorkerEntrypoint {
  async run(source) {
    try {
      const input = typeof source === "string" ? JSON.parse(source)
        : async (operation, input = {}) => {
            const response = await source.read(JSON.stringify({operation, input}));
            if (response === null) throw new Error("Connector read failed.");
            return JSON.parse(response);
          };
      const result = await program(input);
      const json = JSON.stringify(result, (_, value) => {
        if (typeof value === "number" && !Number.isFinite(value)) throw new Error("Invalid number.");
        return value;
      });
      if (!json || json.length > ${OUTPUT}) throw new Error("Return compact JSON.");
      return json;
    } catch {
      return "";
    }
  }
}`;

function connection(scope: Scope, id: string): Recipe | undefined {
  const proposal = scope.connector(id);
  if (!proposal) return;
  const { reason: _, ...recipe } = proposal;
  return recipe;
}

function connectorSource(gateway: Runtime["GATEWAY"], scope: Scope, id: string, recipe: Recipe, check: () => string) {
  const expected = JSON.stringify(recipe);
  let calls = 0;
  let pending = 0;
  let truncated = false;
  let closed = false;
  let failure = "";
  const guard = () => check() || (closed || JSON.stringify(connection(scope, id)) !== expected ? unavailable : "");
  const reject = (reason: string) => {
    failure ||= reason;
    return null;
  };
  const input = new Reader(async raw => {
    pending++;
    try {
      const error = failure || guard();
      if (error) return reject(error);
      if (++calls > CALLS) return reject("Batch limit reached. Use at most 16 connector reads.");
      if (typeof raw !== "string" || raw.length > 8192) return reject(invalid);
      const parsed: unknown = JSON.parse(raw);
      if (!object(parsed) || typeof parsed.operation !== "string" || !object(parsed.input) || !readAllowed(recipe, parsed.operation, parsed.input)) {
        return reject("Only approved GET operations on this connector can run in batch_read.");
      }
      const result = await gateway.readConnector(scope.account, scope.bot, id, parsed.operation, parsed.input, recipe);
      const changed = failure || guard();
      if (changed) return reject(changed);
      if ("error" in result) return reject(result.error);
      if (recipe.provider !== "api" && JSON.parse(result.text).more === true) truncated = true;
      return result.text;
    } catch {
      return reject("Connector read failed.");
    } finally {
      pending--;
    }
  });
  return {
    input,
    error: () => failure || guard() || (pending || !calls ? "Await all connector reads before returning." : ""),
    coverage: () => ({ calls, ...(truncated && { truncated }) }),
    close: () => { closed = true; },
  };
}

function dispose(resource: object) {
  const release = Symbol.dispose in resource && resource[Symbol.dispose];
  if (typeof release === "function") release.call(resource);
}

const moduleOf = (code: string) => "export default (\n" + code.trim().replace(/;$/, "") + "\n);";

async function isolateOf({ account, bot }: Scope, code: string): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(moduleOf(code))));
  return `batch:${account}:${bot}:${Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

/** The same program again shares an isolate, as Cloudflare charges for each one once a day. */
async function run(loader: WorkerLoader, isolate: string, code: string, input: string | Reader) {
  const worker = loader.get(isolate, () => ({
    compatibilityDate: "2026-11-01",
    mainModule: "runner.js",
    modules: { "runner.js": runner, "program.js": moduleOf(code) },
    globalOutbound: null,
    limits: { cpuMs: 100, subRequests: 32 },
  }));
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const entry = worker.getEntrypoint<Program>();
    try {
      const deadline = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), TIMEOUT); });
      return await Promise.race([entry.run(input), deadline]);
    } finally {
      dispose(entry);
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    dispose(worker);
  }
}

export async function readBatch(env: Runtime, scope: Scope, args: Record<string, unknown>): Promise<BuckyAnswer> {
  if (!env.READ_LOADER) return fail("Batch reads unavailable. Use storage or call_connector directly.");
  if (!scope.active()) return fail(expired);
  if (!object(args) || (args.source !== "storage" && args.source !== "connector")) return fail(invalid);
  const storage = args.source === "storage";
  const keys = storage ? ["prefix", "after"] : ["id"];
  if (Object.keys(args).some(k => !["source", "code", "skill", "file", ...keys].includes(k))) return fail(invalid);
  const code = sourceCode(args, scope);
  if (typeof code !== "string" || !code.trim() || code.length > 16_000) return fail(invalid);
  const check = () => {
    if (!scope.active()) return expired;
    if (args.skill !== undefined && sourceCode(args, scope) !== code) return "The skill changed. Check its current definition.";
    return "";
  };

  const { prefix, after = "", id } = args;
  const data = storage && typeof prefix === "string" && prefix ? records(scope, prefix, after) : null;
  const recipe = !storage && typeof id === "string" && ID.test(id) ? connection(scope, id) : undefined;
  const connector = recipe && typeof id === "string" ? connectorSource(env.GATEWAY, scope, id, recipe, check) : null;
  const input = data?.input ?? connector?.input;
  if (!input) return fail(storage ? invalid : unavailable);
  try {
    const isolate = await isolateOf(scope, code);
    const permit = await scope.count(isolate);
    if (permit?.ok === false) return fail(permit.message);
    const result = await run(env.READ_LOADER, isolate, code, input);
    if (result === null) return fail("Batch timed out. Use a smaller batch.");
    const error = connector?.error() ?? check();
    if (error) return fail(error);
    if (!result) return fail(recipe?.provider === "api" ? failed + " API reads return {status,data}. Check fields under response.data." : failed);
    if (typeof result !== "string" || result.length > OUTPUT) return fail("Return compact JSON.");
    const coverage = data?.coverage ?? connector?.coverage();
    return { ok: true, text: JSON.stringify({ ...coverage, result: JSON.parse(result) }) };
  } catch {
    return fail(connector?.error() || check() || failed);
  } finally {
    connector?.close();
  }
}
