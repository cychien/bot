// The Sprite's platform for preview services: `sprite-env` for the guest's own services, and the gateway for exposure,
// which neither the guest API nor a token limited to this Sprite can set.
import { execFile } from "node:child_process";
import type { ServiceName } from "./names.ts";

export const CALL_TIMEOUT_MS = 30_000;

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
  /** The gateway and this Sprite's bot token (BOT_TOKEN), or null on a Sprite without one: its previews stay private. */
  gateway: { url: string; token: string } | null;
  run: (file: string, args: string[]) => Promise<Ran>;
  fetch: typeof fetch;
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
    return this.deps.gateway !== null;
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

  /** The setting outlives the service's deletion, so `down` conceals a service before it unregisters it. */
  async expose(service: ServiceName): Promise<void> {
    await this.setAuth(service, "public");
  }

  /** Fine when the service is already gone: the platform then holds no setting to change. */
  async conceal(service: ServiceName): Promise<void> {
    await this.setAuth(service, "sprite", true);
  }

  /** The gateway sets it on the Sprite its token names, and on no other. */
  private async setAuth(service: ServiceName, auth: "public" | "sprite", missingOk = false): Promise<void> {
    const gateway = this.deps.gateway;
    if (gateway === null) throw new PlatformError("this Sprite has no BOT_TOKEN: run project.py new again");
    let response: Response;
    try {
      response = await this.deps.fetch(`${gateway.url}/v1/sprites/url-auth`, {
        method: "POST",
        body: JSON.stringify({ service, auth }),
        headers: { authorization: `Bearer ${gateway.token}`, "content-type": "application/json", "user-agent": "skit-preview" },
        signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
      });
    } catch (error) {
      throw new PlatformError(`setting ${service} ${auth}: the gateway did not answer (${(error as Error).message})`);
    }
    const text = await response.text();
    if (missingOk && response.status === 404 && text.includes("service_not_found")) return;
    if (!response.ok) throw new PlatformError(`setting ${service} ${auth}: the gateway answered ${response.status} ${text.slice(0, 200)}`);
    const set = JSON.parse(text) as { sprite?: unknown };
    if (set.sprite !== this.deps.sprite) {
      throw new PlatformError(`the gateway set ${service} on ${String(set.sprite)}, the Sprite this one's BOT_TOKEN is named after: give ${this.deps.sprite} a bot token named ${this.deps.sprite}`);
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
}
