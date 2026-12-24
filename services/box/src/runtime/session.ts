import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { freshFetch } from "../freshfetch.ts";

export interface Delivery {
  challenge: string;
  token: string;
  expiresAt: number;
}

export class MachineSession {
  private pending: string | null = null;
  private until = 0;
  private request: Promise<void> | null = null;
  private delivered = () => {};
  private readonly url: URL;
  private readonly locator: string;
  private readonly install: (token: string) => void;

  constructor(gateway: URL, locator: string, install: (token: string) => void) {
    this.url = new URL("/v1/machine/session", gateway);
    this.locator = locator;
    this.install = install;
  }

  accept(delivery: Delivery): boolean {
    if (!this.pending || delivery?.challenge !== this.pending || typeof delivery.token !== "string" ||
        !/^bks1\.[\w-]+\.[\w-]+\.[\w-]+\.\d+\.machine\.\d+\.[\w-]+$/.test(delivery.token) ||
        !Number.isSafeInteger(delivery.expiresAt) || delivery.expiresAt <= Date.now()) return false;
    this.pending = null;
    this.until = delivery.expiresAt;
    this.install(delivery.token);
    this.delivered();
    return true;
  }

  /** Waits `ms`, or until one is delivered: a doorbell asks for it too, and may be given it sooner. */
  async arrival(ms: number): Promise<void> {
    const delivered = new Promise<void>((resolve) => { this.delivered = resolve; });
    await Promise.race([delivered, delay(ms)]);
  }

  ready(): Promise<void> {
    if (this.until > Date.now() + 120_000) return Promise.resolve();
    this.request ??= this.renew().finally(() => {
      this.pending = null;
      this.request = null;
    });
    return this.request;
  }

  private async renew() {
    this.pending = randomBytes(32).toString("hex");
    const res = await freshFetch(this.url, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(15_000),
      headers: { authorization: "Bearer " + this.locator, "x-bucky-challenge": this.pending },
    });
    await res.body?.cancel();
    if (!res.ok || this.pending !== null) throw new Error("Machine session was not delivered");
  }
}
