// What the gateway gives this machine instead of model credentials (`GET /v1/machine/auth`): placeholders carrying only
// the bot token, shaped by the login each harness runs on. Held in memory, never written to disk, and asked for again
// before a turn once it is older than FRESH_MS, so a sign-in the owner switches takes effect on the next process.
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

  /** Asks again when what is held is stale, or names no Claude sign-in yet so one the owner just added counts at once;
   * a failed ask keeps the last answer. */
  async ready(): Promise<void> {
    if (this.held?.claude && this.now() - this.at < FRESH_MS) return;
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
