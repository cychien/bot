// A check that needs only the web runs here, as JavaScript in an isolate, so its bot's computer sleeps on. Cloudflare
// charges for each isolate once a day, however often that runs, so all such checks of a bot share one.
import type { WorkerEntrypoint } from "cloudflare:workers";
import type { ProgramPermit, Refusal } from "../../gateway/src/meter";
import { CHECK_OUTPUT_LIMIT, CHECK_STATE_LIMIT, cut } from "./wire";

/** One object may use 10 isolates at once, and batch reads take some. */
const AT_ONCE = 6;
const RUN_MS = 30_000;
const TRY_MS = 8_000;
const AGAIN_MS = 3_000;
const REQUEST_MS = 10_000;
const REQUESTS = 20;
const ERROR_CHARS = 500;

/** What a check is given: what its last run kept, the event that set it off, the zone of its schedule. */
export interface CheckInput {
  state: string;
  event?: string;
  timezone?: string;
}

/** `error` is ours and `output` then what the program said, which can quote others. `fits` is false for a program that is
 * no check, whatever it is given: it cannot be read, is no function, or answers in another form. */
export type CloudAnswer = { output: string; state: string; error?: undefined } | { output: string; error: string; fits: boolean };
/** It did not run, as its account has no time left. */
export type Refused = { refused: Refusal };

/** Whose programs run: `id` names their isolates, and `count` is asked before each run in one. */
export interface ProgramOwner {
  id: string;
  count(isolate: string): Promise<ProgramPermit | null>;
}

type Ran = { output: string; state?: string } | { thrown: string; at: keyof typeof FAULTS };

declare class Runner extends WorkerEntrypoint {
  run(name: string, input: { state: unknown; event?: unknown; timezone?: string } | null): Promise<Ran>;
}

const FAULTS = { start: "It does not start.", run: "It threw an error.", answer: "It answers in another form." };
const SHAPE = "Return { found, state }, with found as text or null.";

const RUNNER = String.raw`import { WorkerEntrypoint } from "cloudflare:workers";
const web = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const request = new Request(input, init);
  if (!request.headers.has("user-agent")) request.headers.set("user-agent", "Mozilla/5.0 (compatible; web-check/1.0)");
  return web(request, { signal: init?.signal ?? AbortSignal.timeout(${REQUEST_MS}) });
};
Object.defineProperty(globalThis, "caches", { value: undefined });

const failed = (error, name, at) => {
  const line = new RegExp("checks/" + name + "\\.js:(\\d+)").exec(error?.stack ?? "")?.[1];
  const said = error?.name === "Error" ? error.message : String(error);
  return { thrown: said.slice(0, ${ERROR_CHARS}) + (line ? " (line " + line + ")" : ""), at };
};

const read = (result) => {
  if (result === undefined || result === null) return { output: "" };
  if (typeof result !== "object" || Object.keys(result).some((key) => key !== "found" && key !== "state")) throw new TypeError("${SHAPE}");
  const found = result.found ?? "";
  if (typeof found !== "string") throw new TypeError("${SHAPE}");
  const state = result.state === undefined ? undefined : JSON.stringify(result.state);
  if (state?.length > ${CHECK_STATE_LIMIT}) throw new RangeError("state may hold up to ${CHECK_STATE_LIMIT} characters as JSON.");
  return { output: found.slice(0, ${CHECK_OUTPUT_LIMIT + 1}), state };
};

export default class extends WorkerEntrypoint {
  async run(name, input) {
    let program;
    try {
      ({ default: program } = await import("./checks/" + name + ".js"));
      if (typeof program !== "function") throw new TypeError("It is no function.");
    } catch (error) {
      return failed(error, name, "start");
    }
    let result;
    try {
      result = input && (await program(input));
    } catch (error) {
      return failed(error, name, "run");
    }
    try {
      return read(result);
    } catch (error) {
      return failed(error, name, error instanceof RangeError ? "run" : "answer");
    }
  }
}`;

export class CloudChecks {
  private readonly line: (() => void)[] = [];
  private free = AT_ONCE;

  constructor(
    private readonly loader: WorkerLoader | undefined,
    private readonly waits = { againMs: AGAIN_MS, runMs: RUN_MS, tryMs: TRY_MS },
  ) {}

  /** `programs` are all of the bot's by automation. A failed one is tried once more by itself, as another that is broken
   * or greedy takes the whole isolate down. */
  async run(owner: ProgramOwner, programs: Record<string, string>, id: string, input: CheckInput): Promise<CloudAnswer | Refused> {
    const first = await this.inLine(() => this.attempt(owner, programs, id, input, this.waits.runMs));
    if ("refused" in first || first.error === undefined) return first;
    await new Promise((after) => setTimeout(after, this.waits.againMs));
    return this.inLine(() => this.attempt(owner, { [id]: programs[id]! }, id, input, this.waits.runMs));
  }

  /** One run at once for a program about to be saved, as its bot waits for that. Without `input` it only has to start. */
  try(owner: ProgramOwner, id: string, program: string, input: CheckInput | null): Promise<CloudAnswer | Refused> {
    return this.attempt(owner, { [id]: program }, id, input, this.waits.tryMs);
  }

  private async inLine<T>(work: () => Promise<T>): Promise<T> {
    if (this.free > 0) this.free--;
    else await new Promise<void>((turn) => this.line.push(turn));
    try {
      return await work();
    } finally {
      const next = this.line.shift();
      if (next) next();
      else this.free++;
    }
  }

  private async attempt(owner: ProgramOwner, programs: Record<string, string>, id: string, input: CheckInput | null, limitMs: number): Promise<CloudAnswer | Refused> {
    if (!this.loader) return { output: "", error: "It cannot run in the cloud here.", fits: false };
    const modules = Object.fromEntries(Object.keys(programs).sort().map((name) => [`checks/${name}.js`, moduleOf(programs[name]!)]));
    const key = `${owner.id}:${await digest(JSON.stringify(modules))}`;
    const permit = await owner.count(key);
    if (permit?.ok === false) return { refused: permit };
    return ask(this.loader.get(key, () => isolate(modules)), id, input, limitMs);
  }
}

const isolate = (modules: Record<string, string>): WorkerLoaderWorkerCode => ({
  compatibilityDate: "2026-11-01",
  compatibilityFlags: ["global_fetch_strictly_public"],
  mainModule: "runner.js",
  modules: { "runner.js": RUNNER, ...modules },
  limits: { cpuMs: 500, subRequests: REQUESTS },
});

async function ask(worker: WorkerStub, id: string, input: CheckInput | null, limitMs: number): Promise<CloudAnswer> {
  const entry = worker.getEntrypoint<Runner>();
  let stop = () => {};
  const late = new Promise<null>((resolve) => {
    const timer = setTimeout(() => resolve(null), limitMs);
    stop = () => clearTimeout(timer);
  });
  try {
    const ran = await Promise.race([entry.run(id, input && { ...input, state: parsed(input.state), ...(input.event && { event: parsed(input.event) }) }), late]);
    if (ran === null) return { output: "", error: `It was stopped after ${limitMs / 1000} seconds.`, fits: true };
    if ("thrown" in ran) return { output: ran.thrown, error: FAULTS[ran.at], fits: ran.at === "run" };
    return { output: cut(ran.output, CHECK_OUTPUT_LIMIT), state: ran.state ?? input?.state ?? "" };
  } catch (error) {
    return failed(error instanceof Error ? error : new Error(String(error)), id);
  } finally {
    stop();
    for (const stub of [entry, worker]) (stub as Partial<Disposable>)[Symbol.dispose]?.();
  }
}

const parsed = (text: string): unknown => (text ? JSON.parse(text) : null);

/** The program keeps its own line numbers. */
const moduleOf = (program: string) => `export default (${program.trim().replace(/;$/, "")}\n);`;

/** The isolate itself failed: Cloudflare could not read the program, or stopped it for what it used. The local runtime
 * says the first in words alone. */
function failed({ name, message }: Error, id: string): CloudAnswer {
  const local = /^Failed to start Worker:\s*(?:Uncaught\s+)?([\s\S]*)/.exec(message)?.[1];
  if (local === undefined && name !== "SyntaxError") return { output: cut(message, ERROR_CHARS), error: "It was stopped.", fits: true };
  const line = new RegExp(`checks/${id}\\.js:(\\d+)`).exec(message)?.[1];
  return { output: cut((local ?? `${name}: ${message}`).split("\n")[0]!.trim(), ERROR_CHARS) + (line ? ` (line ${line})` : ""), error: FAULTS.start, fits: false };
}

async function digest(text: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
