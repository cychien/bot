import type { HarnessId, SessionId } from "../../chat/src/wire.ts";
import type { MachineAuth, RuntimeLeases, RuntimeScope } from "../../gateway/src/modelauth.ts";
import type { BoxConfig } from "./config.ts";
import { freshFetch } from "./freshfetch.ts";
import { modelBridge } from "./modelbridge.ts";
import { type ModelWatch, Unreached } from "./outage.ts";

export type { MachineAuth };

export const FRESH_MS = 60_000;
const TIMEOUT_MS = 5_000;

type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

export class GatewayAuth {
  private held: MachineAuth | null = null;
  private leases?: RuntimeLeases;
  private bridge: Awaited<ReturnType<typeof modelBridge>> | null = null;

  private at = 0;
  private asking: Promise<void> | null = null;
  private unreached = false;
  watch: ModelWatch = { unanswered: () => false, answered: () => {} };

  private readonly gateway: URL;
  private readonly readToken: () => string;
  private readonly fetcher: Fetcher;
  private readonly now: () => number;

  constructor(gateway: URL, token: string | (() => string), fetcher: Fetcher = freshFetch, now: () => number = Date.now) {
    this.gateway = gateway;
    this.readToken = typeof token === "string" ? () => token : token;
    this.fetcher = fetcher;
    this.now = now;
  }

  static async start(gateway: URL, token: string | (() => string), services?: Pick<BoxConfig, "tools" | "telemetry">): Promise<GatewayAuth> {
    const auth = new GatewayAuth(gateway, token);
    auth.bridge = await modelBridge(gateway, scope => auth.credential(scope), () => auth.watch, services);
    return auth;
  }

  client(config: BoxConfig): BoxConfig {
    if (!this.bridge) throw new Error("Gateway transport is not running");
    return { ...config, ...this.bridge.client };
  }

  /** Null when the gateway refuses this machine one, `Unreached` when it could not be asked. */
  private async credential(scope: RuntimeScope | "legacy"): Promise<string | null> {
    const token = this.readToken();
    if (scope === "legacy") return token.startsWith("sg_") ? token : null;
    if (token.startsWith("sg_")) return token;
    if (!this.leases || this.leases.expiresAt <= this.now() + 30_000) await this.refresh();
    if (this.leases && this.leases.expiresAt > this.now()) return this.leases[scope];
    if (this.unreached) throw new Unreached("The gateway could not be reached");
    return null;
  }

  /** The machine is about to sleep: leaves its model sockets where they stay open. */
  async leave(): Promise<void> {
    await this.bridge?.leave();
  }

  /** The machine slept, and a connection that died meanwhile still looks open: ends those that cannot be trusted. */
  awoke(slept: number): void {
    this.bridge?.awoke(slept);
  }

  /** A turn is expected in one of `conversations`, by the ids their harness gave them: have its model socket open before
   * it asks. */
  reopen(conversations: readonly string[]): void {
    this.bridge?.reopen(conversations);
  }

  close(): void {
    this.bridge?.close();
    this.leases = undefined;
    this.held = null;
  }

  /** The machine's sign-in, with model addresses of its own for the process of `session`. */
  current(session?: SessionId): MachineAuth | null {
    if (!this.held || !this.bridge || session === undefined) return this.held;
    return this.bridge.forSession(this.held, session);
  }

  async ready(harness?: HarnessId): Promise<void> {
    if (this.held && (!harness || this.held[harness]) && this.now() - this.at < FRESH_MS) return;
    return this.refresh();
  }

  private async refresh(): Promise<void> {
    this.asking ??= this.ask().finally(() => {
      this.asking = null;
    });
    return this.asking;
  }

  private async ask(): Promise<void> {
    const token = this.readToken();
    try {
      const response = await this.fetcher(new URL("/v1/machine/auth", this.gateway).href, {
        headers: { authorization: `Bearer ${token}`, "x-bucky-credentials": "scoped" },
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const refused = response.status === 401 || response.status === 403;
      this.unreached = !response.ok && !refused;
      if (!response.ok) {
        if (refused) {
          if (token !== this.readToken()) return this.ask();
          this.leases = undefined;
          this.held = null;
        }
        console.error(`box: the gateway answered ${response.status} for this machine's model sign-in`);
        return;
      }
      const machine = (await response.json()) as MachineAuth;
      this.leases = machine.leases;
      this.held = this.bridge?.forMachine(machine) ?? machine;
      this.at = this.now();
    } catch (error) {
      this.unreached = true;
      console.error(`box: cannot reach the gateway for this machine's model sign-in: ${(error as Error).message}`);
    }
  }
}
