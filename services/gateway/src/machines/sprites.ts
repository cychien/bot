// The Sprites provider: one Fly organization per cell. It only translates MachineProvider's verbs to the Sprites API
// with the cell's own token; placement, slots, the line, the lease's timing, and the settings are the pool's.
import type { Env } from "../env";
import { type CellFull, type CellId, type CellInfo, type ExecResult, type Listed, MachineNameTaken, type MachineName, type MachineProvider, type MachineRef, type MachineStatus, type MinuteCost, type Occupancy, SPRITES } from "../machine";
import { MINUTE_MS } from "../meter";
import { SPRITES_API, SPRITES_API_BETA } from "../sprites";

export { SPRITES } from "../machine";
/** The Sprite a cell's machines fork from, one per organization (checkpoints and forks are organization-scoped). */
export const TEMPLATE_SPRITE = "bot-template";

export function templateSprite(env: Env): string {
  return env.BOT_TEMPLATE_SPRITE || TEMPLATE_SPRITE;
}

/** Either template a shared organization holds: no bot may take, act on, or delete one. */
export function isTemplateSprite(env: Env, name: string): boolean {
  return name === TEMPLATE_SPRITE || name === templateSprite(env);
}
const CALL_TIMEOUT_MS = 30_000;
/** The control plane caps one keep-awake lease at an hour; the pool renews well inside it. */
const LEASE_CAP_MS = 60 * 60_000;
const LABEL = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
/** The Fly project that holds every Sprite of a cell. */
const PROJECT = "default";
const GIB_HOUR = 1024 ** 3 * 3600;
/** In US dollars, from https://fly.io/pricing. Stored bytes already include a suspended Sprite's memory image. */
const RATES = {
  cpuSecond: 0.0385 / 3600,
  memoryByteSecond: 0.021875 / GIB_HOUR,
  hotByteSecond: 0.000683 / GIB_HOUR,
  storedByteSecond: 0.000027 / GIB_HOUR,
  write: 0.005 / 1000,
};

/** `https://http--<name>--default--<cell>.sprites.app`, or null unless both are hostname labels without `--` and the
 * host fits one 63-character label. The one place a Sprite's origin is derived. */
export function spriteUrl(cell: CellId, name: MachineName): string | null {
  if (![name, cell].every((part) => LABEL.test(part) && !part.includes("--"))) return null;
  const host = `http--${name}--${PROJECT}--${cell}`;
  return host.length <= 63 ? `https://${host}.sprites.app` : null;
}

export class SpritesError extends Error {}

/** What a list says of one Sprite. */
interface SpriteListed {
  name: MachineName;
  status: string;
  last_start?: { at_ms: number } | null;
  updated_at_ms?: number;
  url_settings?: { services?: Record<string, { auth?: string }> };
}

/** What Fly bills one Sprite for in one minute. */
interface SpriteUsage {
  sprite_ref: string;
  start: string;
  cpu_time_sec: number | null;
  reserved_memory_byte_sec: number | null;
  hot_storage_byte_sec: number | null;
  storage_byte_sec: number | null;
  /** The part of that which keeps the memory of one asleep. */
  suspend_storage_byte_sec: number | null;
  storage_write_requests: number | null;
}

/** A cell's token, kept where the pool keeps it; never logged or returned. */
export type CellToken = (cell: CellId) => Promise<string>;

/** Workers cannot fetch with `redirect: "error"`, so a redirect is refused here: the cell's token never follows one. */
async function refuseRedirect(response: Response, what: string): Promise<Response> {
  if (response.status < 300 || response.status >= 400) return response;
  await response.body?.cancel();
  throw new SpritesError(`${what} with a redirect (${response.status})`);
}

export class SpriteProvider implements MachineProvider {
  readonly id = SPRITES;
  private readonly env: Env;
  private readonly token: CellToken;

  constructor(env: Env, token: CellToken) {
    this.env = env;
    this.token = token;
  }

  private async call(cell: CellId, method: string, path: string, body?: unknown, timeoutMs = CALL_TIMEOUT_MS): Promise<Response> {
    let response: Response;
    try {
      response = await fetch(`${this.env.SPRITES_API ?? SPRITES_API}${path}`, {
        method,
        redirect: "manual",
        headers: { authorization: `Bearer ${await this.token(cell)}`, "content-type": "application/json", "sprites-api-beta": SPRITES_API_BETA },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new SpritesError(`Sprites did not answer ${method} ${path}: ${String(error)}`);
    }
    return refuseRedirect(response, `Sprites answered ${method} ${path}`);
  }

  private async json(cell: CellId, method: string, path: string, body?: unknown): Promise<Record<string, unknown>> {
    const response = await this.call(cell, method, path, body);
    const text = await response.text();
    if (!response.ok) throw new SpritesError(`Sprites answered ${method} ${path} with ${response.status}: ${text.slice(0, 200)}`);
    const lines = text.split("\n").filter((l) => l.trim());
    const parsed = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    const failed = parsed.find((e) => e.type === "error");
    if (failed) throw new SpritesError(`Sprites refused ${method} ${path}: ${JSON.stringify(failed.error ?? failed).slice(0, 200)}`);
    return parsed.length === 1 ? parsed[0]! : { events: parsed };
  }

  private ref(cell: CellId, name: MachineName): MachineRef {
    const origin = spriteUrl(cell, name);
    if (origin === null) throw new SpritesError(`${name} in ${cell} has no Sprite URL`);
    return { provider: SPRITES, cell, name, origin };
  }

  async cell(cell: CellId): Promise<CellInfo> {
    const listed = await this.json(cell, "GET", "/sprites?page_size=1");
    const org = (listed.org ?? {}) as Record<string, unknown>;
    if (org.name !== undefined && org.name !== cell) throw new SpritesError(`This token reads ${String(org.name)}, not ${cell}`);
    const limit = typeof org.running_limit === "number" ? org.running_limit : null;
    return { cell, runningLimit: limit, template: templateSprite(this.env) };
  }

  async create(cell: CellId, name: MachineName): Promise<MachineRef> {
    const ref = this.ref(cell, name);
    const found = await this.call(cell, "GET", `/sprites/${name}`);
    await found.body?.cancel();
    if (found.ok) throw new MachineNameTaken(name);
    if (found.status !== 404) throw new SpritesError(`Sprites answered GET /sprites/${name} with ${found.status}`);
    await this.json(cell, "POST", `/sprites/${templateSprite(this.env)}/fork`, { ...(this.env.BOT_TEMPLATE ? { id: this.env.BOT_TEMPLATE } : {}), new_sprite_name: name, url_settings: { auth: "sprite" } });
    const made = (await (await this.call(cell, "GET", `/sprites/${name}`)).json()) as Record<string, unknown>;
    if (made.organization !== undefined && made.organization !== cell) {
      await this.destroy({ ...ref, cell: String(made.organization) }).catch(() => {});
      throw new SpritesError(`The fork of ${name} landed in ${String(made.organization)}, not ${cell}; it was deleted`);
    }
    return ref;
  }

  async rebuildTemplate(cell: CellId): Promise<CellInfo> {
    await this.json(cell, "POST", `/sprites/${templateSprite(this.env)}/checkpoint`, {});
    return this.cell(cell);
  }

  async wake(machine: MachineRef, body: string): Promise<{ woke: true } | CellFull> {
    const response = await fetch(`${machine.origin}/doorbell`, {
      method: "POST",
      redirect: "manual",
      headers: { authorization: `Bearer ${await this.token(machine.cell)}`, "content-type": "application/json" },
      body,
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    }).catch((error: unknown) => {
      throw new SpritesError(`The doorbell of ${machine.name} did not answer: ${String(error)}`);
    });
    await refuseRedirect(response, `The doorbell of ${machine.name} answered`);
    const text = await response.text();
    if (response.status === 202 || response.ok) return { woke: true };
    if (response.status === 502 && /unavailable/i.test(text)) return { full: true, limit: 0 };
    throw new SpritesError(`The doorbell of ${machine.name} answered ${response.status}`);
  }

  async keepAwake(machine: MachineRef, until: number | null): Promise<void> {
    const path = `/sprites/${machine.name}/keep-awake`;
    const response =
      until === null
        ? await this.call(machine.cell, "DELETE", path)
        : await this.call(machine.cell, "POST", path, { duration_ms: Math.max(1_000, Math.min(LEASE_CAP_MS, until - Date.now())) });
    await response.body?.cancel();
    if (!response.ok && response.status !== 404) throw new SpritesError(`The keep-awake lease of ${machine.name} answered ${response.status}`);
  }

  async suspend(machine: MachineRef): Promise<void> {
    const response = await this.call(machine.cell, "POST", `/sprites/${machine.name}/suspend`, {});
    await response.body?.cancel();
    if (!response.ok && response.status !== 409) throw new SpritesError(`Suspending ${machine.name} answered ${response.status}`);
  }

  async stop(machine: MachineRef, asleepSince: number): Promise<boolean> {
    const { status, last_start } = await this.json(machine.cell, "GET", `/sprites/${machine.name}`);
    const startedAt = Number((last_start as { at_ms?: unknown } | null | undefined)?.at_ms ?? 0);
    if (status === "running" || startedAt > asleepSince) return false;
    await this.json(machine.cell, "POST", `/sprites/${machine.name}/stop`, { cold: true });
    return true;
  }

  async destroy(machine: MachineRef): Promise<void> {
    const response = await this.call(machine.cell, "DELETE", `/sprites/${machine.name}`);
    await response.body?.cancel();
    if (!response.ok && response.status !== 404) throw new SpritesError(`Deleting ${machine.name} answered ${response.status}`);
  }

  async exec(machine: MachineRef, argv: string[], env: Record<string, string>, timeoutMs: number): Promise<ExecResult> {
    const response = await this.call(machine.cell, "POST", `/sprites/${machine.name}/exec`, { argv, env, timeout_ms: timeoutMs, stream: false }, timeoutMs + 10_000);
    const text = await response.text();
    const events = text.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as Record<string, unknown>);
    const limit = events.find((e) => JSON.stringify(e).includes("org_limit_exceeded"));
    if (limit) throw new SpritesError("org_limit_exceeded");
    const done = events.find((e) => e.type === "exec");
    if (!response.ok || !done) throw new SpritesError(`Running a command on ${machine.name} answered ${response.status}`);
    return { exit: Number(done.exit_status ?? -1), stdout: String(done.stdout ?? ""), stderr: String(done.stderr ?? "") };
  }

  async writeFile(machine: MachineRef, path: string, content: Uint8Array, mode: number): Promise<void> {
    const encoded = btoa(String.fromCharCode(...content));
    const script = "import base64,os,sys;p=sys.argv[1];os.makedirs(os.path.dirname(p),mode=0o700,exist_ok=True);f=os.open(p,os.O_WRONLY|os.O_CREAT|os.O_TRUNC,int(sys.argv[2],8));os.write(f,base64.b64decode(os.environ['CONTENT']));os.close(f);os.chmod(p,int(sys.argv[2],8))";
    const done = await this.exec(machine, ["python3", "-I", "-c", script, path, mode.toString(8)], { CONTENT: encoded }, CALL_TIMEOUT_MS);
    if (done.exit !== 0) throw new SpritesError(`Writing ${path} on ${machine.name} exited ${done.exit}`);
  }

  async status(machine: MachineRef): Promise<MachineStatus> {
    const response = await this.call(machine.cell, "GET", `/sprites/${machine.name}`);
    if (response.status === 404) {
      await response.body?.cancel();
      return "missing";
    }
    if (!response.ok) {
      await response.body?.cancel();
      return "failed";
    }
    const status = String(((await response.json()) as Record<string, unknown>).status ?? "");
    return status === "running" ? "running" : status === "suspended" || status === "warm" || status === "cold" ? "suspended" : status === "stopped" ? "stopped" : "failed";
  }

  async closePage(machine: MachineRef, service: string): Promise<void> {
    await this.json(machine.cell, "PUT", `/sprites/${machine.name}`, { url_settings: { services: { [service]: { auth: "sprite" } } } });
  }

  async occupancy(cell: CellId): Promise<Occupancy> {
    const machines = new Map<MachineName, Listed>();
    let running = 0;
    let runningLimit = 0;
    let page: string | null = null;
    do {
      const listed = await this.json(cell, "GET", `/sprites?page_size=50${page ? `&page_token=${encodeURIComponent(page)}` : ""}`);
      for (const s of (listed.sprites ?? []) as SpriteListed[]) {
        machines.set(s.name, {
          running: s.status === "running",
          startedAt: s.last_start?.at_ms ?? 0,
          changedAt: s.updated_at_ms ?? 0,
          pages: Object.entries(s.url_settings?.services ?? {}).filter(([, page]) => page.auth === "public").map(([service]) => service),
        });
      }
      const org = (listed.org ?? {}) as Record<string, unknown>;
      running = Number(org.running ?? listed.running ?? 0);
      runningLimit = Number(org.running_limit ?? listed.running_limit ?? 0);
      page = ((listed.pagination ?? {}) as Record<string, unknown>).next_page_token as string | null;
    } while (page);
    return { machines, running: Math.max(running, [...machines.values()].filter((m) => m.running).length), runningLimit };
  }

  async costs(cell: CellId, from: number, to: number): Promise<Map<MachineName, MinuteCost[]>> {
    const costs = new Map<MachineName, MinuteCost[]>();
    for (const u of await this.usage(cell, from, to)) {
      const [project, name] = u.sprite_ref.split("/");
      if (project !== PROJECT || !name) continue;
      const cpu = (u.cpu_time_sec ?? 0) * RATES.cpuSecond;
      const memory = (u.reserved_memory_byte_sec ?? 0) * RATES.memoryByteSecond;
      const disk = (u.hot_storage_byte_sec ?? 0) * RATES.hotByteSecond + (u.storage_byte_sec ?? 0) * RATES.storedByteSecond + (u.storage_write_requests ?? 0) * RATES.write;
      if (cpu + memory + disk === 0) continue;
      const minutes = costs.get(name) ?? [];
      minutes.push({ at: Date.parse(u.start), cpu, memory, disk, storedBytes: ((u.storage_byte_sec ?? 0) - (u.suspend_storage_byte_sec ?? 0)) / 60 });
      costs.set(name, minutes);
    }
    return costs;
  }

  /** Fly refuses to answer with more than 10,000 rows, so a cell with many Sprites is read in halves. */
  private async usage(cell: CellId, from: number, to: number): Promise<SpriteUsage[]> {
    const query = new URLSearchParams({ group_by: "sprite", interval: "1m", start: new Date(from).toISOString(), end: new Date(to).toISOString() });
    const response = await this.call(cell, "GET", `/usage?${query}`);
    const text = await response.text();
    if (response.ok) return (JSON.parse(text) as { usage: SpriteUsage[] }).usage;
    if (!text.includes("usage_query_too_large") || to - from <= MINUTE_MS) throw new SpritesError(`Sprites answered GET /usage with ${response.status}: ${text.slice(0, 200)}`);
    const middle = from + Math.floor((to - from) / 2 / MINUTE_MS) * MINUTE_MS;
    return [...(await this.usage(cell, from, middle)), ...(await this.usage(cell, middle, to))];
  }
}
