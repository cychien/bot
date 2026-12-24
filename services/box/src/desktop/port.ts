import { once } from "node:events";
import type { AddressInfo, Server } from "node:net";
import { userInfo } from "node:os";
import { type System, guard } from "./desktop.ts";

/** After a box that is replaced, its port takes a moment to come free. */
const TRY_AGAIN_MS = 3_000;

/** A port of this machine for the bot's own programs alone. */
export class GuardedPort {
  /** Where it listens. */
  at: number;
  private readonly system: Pick<System, "run">;
  private readonly now: () => number;
  private server: Server | null = null;
  private triedAt = 0;

  constructor(at: number, system: Pick<System, "run">, now: () => number = Date.now) {
    this.at = at;
    this.system = system;
    this.now = now;
  }

  /** Whether it opened just now. */
  async open(make: () => Server): Promise<boolean> {
    if (this.server || this.now() - this.triedAt < TRY_AGAIN_MS) return false;
    this.triedAt = this.now();
    const server = (this.server = make());
    try {
      await this.system.run("sudo", ["-n", "nft", "-f", "-"], { input: guard(userInfo().uid) });
      await once(server.listen(this.at, "127.0.0.1"), "listening");
      this.at = (server.address() as AddressInfo).port;
      return true;
    } catch (error) {
      this.server = null;
      console.error(`box: port ${this.at}:`, error);
      return false;
    }
  }

  close(): void {
    this.server?.close();
    this.server = null;
  }
}
