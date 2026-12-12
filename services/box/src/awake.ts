// A Sprite suspends once it has gone its idle timeout without inbound traffic: the box's outbound link and its running
// turns do not count. So while the box has work, it holds the Sprite's keep-awake lease, and releases it once idle so
// the idle timeout starts then.
import { spawn } from "node:child_process";

export const LEASE_MS = 15 * 60_000;
export const RENEW_BEFORE_MS = 5 * 60_000;
export const RETRY_MS = 30_000;

export type LeaseAction = "hold" | "release" | "none";

/** Hold the lease while busy, renewed RENEW_BEFORE_MS before it ends; release one still running once idle. */
export function leaseAction(busy: boolean, heldUntil: number | null, now: number): LeaseAction {
  if (busy) return heldUntil === null || heldUntil - now <= RENEW_BEFORE_MS ? "hold" : "none";
  return heldUntil !== null && heldUntil > now ? "release" : "none";
}

/** The lease through `sprite-env keep-awake`, one call at a time; a failed call is tried again after RETRY_MS. Without a
 * `sprite-env` (off a Sprite) it does nothing. */
export class AwakeLease {
  private heldUntil: number | null = null;
  private calling = false;
  private retryAt = 0;
  private readonly spriteEnv: string | null;
  private readonly spawner: typeof spawn;
  private readonly now: () => number;

  constructor(spriteEnv: string | null, spawner: typeof spawn = spawn, now: () => number = Date.now) {
    this.spriteEnv = spriteEnv;
    this.spawner = spawner;
    this.now = now;
  }

  update(busy: boolean): void {
    if (this.spriteEnv === null || this.calling || this.now() < this.retryAt) return;
    const action = leaseAction(busy, this.heldUntil, this.now());
    if (action === "none") return;
    const startedAt = this.now();
    const args = action === "hold" ? ["keep-awake", "--for", `${LEASE_MS / 60_000}m`] : ["keep-awake", "--release"];
    this.calling = true;
    const child = this.spawner(this.spriteEnv, args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr?.on("data", (chunk) => (stderr += chunk));
    const ended = (ok: boolean, why: string) => {
      if (!this.calling) return;
      this.calling = false;
      if (ok) {
        this.heldUntil = action === "hold" ? startedAt + LEASE_MS : null;
        return;
      }
      this.retryAt = this.now() + RETRY_MS;
      process.stderr.write(`awake: keep-awake ${action} failed: ${why}\n`);
    };
    child.on("error", (error) => ended(false, error.message));
    child.on("exit", (code) => ended(code === 0, `exit ${code}: ${stderr.trim()}`));
  }
}
