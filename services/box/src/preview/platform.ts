// The Sprite's platform for preview services: `sprite-env` for the guest's own services, and the HTTP API, with the
// Sprite's own token, for exposure, which the guest API cannot set.
import { execFile } from "node:child_process";
import type { ServiceName } from "./names.ts";

export const CALL_TIMEOUT_MS = 30_000;
export const API = "https://api.sprites.dev";
export const API_BETA = "2026-12-01";

export type Exposure = "public" | "authenticated";

export interface Registered {
  name: string;
  argv: string[];
  port: number | null;
  exposure: Exposure | "unknown";
}

export interface Ran {
  code: number;
  stdout: string;
  stderr: string;
}

export interface PlatformDeps {
  spriteEnv: string;
  sprite: string;
  /** A token limited to this Sprite (SPRITE_TOKEN), or null on a Sprite provisioned before previews could be public. */
  token: string | null;
  run: (file: string, args: string[]) => Promise<Ran>;
  fetch: typeof fetch;
  /** Held across the read and the write of the Sprite's URL settings, which hold every service's exposure at once. */
  lock: () => () => void;
}

export class PlatformError extends Error {}

export function runFile(file: string, args: string[]): Promise<Ran> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: CALL_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
      resolve({ code, stdout, stderr: stderr || (error ? error.message : "") });
    });
  });
}

export class Platform {
  private readonly deps: PlatformDeps;

  constructor(deps: PlatformDeps) {
    this.deps = deps;
  }

  get canExpose(): boolean {
    return this.deps.token !== null;
  }

  async list(): Promise<Registered[]> {
    const answer = await this.spriteEnv(["services", "list"]);
    const services = (JSON.parse(answer).services ?? {}) as Record<string, { process?: { argv?: string[] }; endpoint?: { port?: number }; exposure?: string }>;
    return Object.entries(services).map(([name, s]) => ({
      name,
      argv: s.process?.argv ?? [],
      port: s.endpoint?.port ?? null,
      exposure: s.exposure === "public" || s.exposure === "authenticated" ? s.exposure : "unknown",
    }));
  }

  /** `services create` when the argv or port differs (it replaces in place), else `services restart`. */
  async start(service: ServiceName, argv: string[], port: number): Promise<"created" | "restarted"> {
    const have = (await this.list()).find((s) => s.name === service);
    if (have && have.port === port && JSON.stringify(have.argv) === JSON.stringify(argv)) {
      await this.spriteEnv(["services", "restart", service]);
      return "restarted";
    }
    await this.spriteEnv(["services", "create", service, "--http-port", String(port), "--restart", "always", "--", ...argv]);
    return "created";
  }

  /** The setting stays with the name, so `down` conceals a service before it unregisters it. */
  async expose(service: ServiceName): Promise<void> {
    await this.editServices((services) => ({ ...services, [service]: { auth: "public" } }));
  }

  /** A PUT replaces every URL setting, so a service left out returns to the org's sign-in. */
  async conceal(service: ServiceName): Promise<void> {
    await this.editServices((services) => Object.fromEntries(Object.entries(services).filter(([name]) => name !== service)));
  }

  private async editServices(edit: (services: Record<string, unknown>) => Record<string, unknown>): Promise<void> {
    if (this.deps.token === null) throw new PlatformError("this Sprite has no SPRITE_TOKEN: run project.py new again");
    const release = this.deps.lock();
    try {
      const url = `${API}/v1/sprites/${this.deps.sprite}`;
      const current = await this.api(url, { method: "GET" });
      const settings = ((current.data ?? current) as { url_settings?: Record<string, unknown> }).url_settings ?? {};
      const services = (settings.services ?? {}) as Record<string, unknown>;
      const next = edit(services);
      if (JSON.stringify(next) === JSON.stringify(services)) return;
      await this.api(url, { method: "PUT", body: JSON.stringify({ url_settings: { ...settings, services: next } }) });
    } finally {
      release();
    }
  }

  async remove(service: ServiceName): Promise<void> {
    const answer = await this.deps.run(this.deps.spriteEnv, ["services", "delete", service]);
    if (answer.code !== 0 && !/404|not.?found/i.test(answer.stderr + answer.stdout)) {
      throw new PlatformError(`sprite-env services delete ${service}: ${(answer.stderr || answer.stdout).trim()}`);
    }
  }

  private async spriteEnv(args: string[]): Promise<string> {
    const answer = await this.deps.run(this.deps.spriteEnv, args);
    if (answer.code !== 0) throw new PlatformError(`sprite-env ${args.slice(0, 2).join(" ")}: ${(answer.stderr || answer.stdout).trim()}`);
    return answer.stdout;
  }

  private async api(url: string, init: { method: string; body?: string }): Promise<Record<string, unknown>> {
    const response = await this.deps.fetch(url, {
      ...init,
      headers: { authorization: `Bearer ${this.deps.token}`, "content-type": "application/json", "sprites-api-beta": API_BETA, "user-agent": "skit-preview" },
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
    const text = await response.text();
    if (!response.ok) throw new PlatformError(`${init.method} ${url}: ${response.status} ${text.slice(0, 200)}`);
    return text ? (JSON.parse(text) as Record<string, unknown>) : {};
  }
}
