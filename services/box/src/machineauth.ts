import type { HarnessId } from "../../chat/src/wire.ts";
import type { MachineAuth } from "../../gateway/src/modelauth.ts";

export type { MachineAuth };

export const FRESH_MS = 60_000;
const TIMEOUT_MS = 5_000;

type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

export class GatewayAuth {
  private held: MachineAuth | null = null;
  private at = 0;
  private asking: Promise<void> | null = null;

  private readonly gateway: URL;
  private readonly token: string;
  private readonly fetcher: Fetcher;
  private readonly now: () => number;

  constructor(gateway: URL, token: string, fetcher: Fetcher = fetch, now: () => number = Date.now) {
    this.gateway = gateway;
    this.token = token;
    this.fetcher = fetcher;
    this.now = now;
  }

  current(): MachineAuth | null {
    return this.held;
  }

  async ready(harness?: HarnessId): Promise<void> {
    if (this.held && (!harness || this.held[harness]) && this.now() - this.at < FRESH_MS) return;
    this.asking ??= this.ask().finally(() => {
      this.asking = null;
    });
    return this.asking;
  }

  private async ask(): Promise<void> {
    try {
      const response = await this.fetcher(new URL("/v1/machine/auth", this.gateway).href, {
        headers: { authorization: `Bearer ${this.token}` },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!response.ok) {
        console.error(`box: the gateway answered ${response.status} for this machine's model sign-in`);
        return;
      }
      this.held = (await response.json()) as MachineAuth;
      this.at = this.now();
    } catch (error) {
      console.error(`box: cannot reach the gateway for this machine's model sign-in: ${(error as Error).message}`);
    }
  }
}
