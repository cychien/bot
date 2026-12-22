// A Sprite suspends once it has gone its idle timeout without inbound traffic: the box's outbound link and its running
// turns do not count. So while the box has work, it holds the Sprite's keep-awake lease, and releases it once idle so
// the idle timeout starts then.
import { type ChildProcess, spawn } from "node:child_process";

export const LEASE_MS = 15 * 60_000;
export const RENEW_BEFORE_MS = 5 * 60_000;
export const RETRY_MS = 30_000;
export const CALL_TIMEOUT_MS = 30_000;

/** Until when this box holds the lease, none, or unknown: a box that starts may find one an earlier box held. */
export type Held = number | "none" | "unknown";
export type LeaseAction = "hold" | "release" | "none";
/** Who holds the Sprite's lease, as the Desk's welcome says: the gateway's pool, this box, or not yet known. */
export type LeaseHolder = "pool" | "box" | "undecided";

/** Hold the lease while busy, renewed RENEW_BEFORE_MS before it ends; release one that may still run once idle. Once
 * the pool holds it, the box does neither, and its own last lease runs out by itself. Until the Desk says, the box
 * holds while busy but never releases, since the lease it would release may be the pool's. */
export function leaseAction(busy: boolean, held: Held, now: number, holder: LeaseHolder = "box"): LeaseAction {
  if (holder === "pool") return "none";
  if (busy) return held === "none" || held === "unknown" || held - now <= RENEW_BEFORE_MS ? "hold" : "none";
  if (holder === "undecided") return "none";
  return held === "unknown" || (held !== "none" && held > now) ? "release" : "none";
}

/** The lease through `sprite-env keep-awake`, one call at a time; a call that fails or hangs past CALL_TIMEOUT_MS may
 * still have taken effect, so the lease becomes unknown and the next call comes after RETRY_MS. Without a `sprite-env`
 * (off a Sprite) it does nothing. */
export class AwakeLease {
  private held: Held = "unknown";
  private holder: LeaseHolder = "undecided";
  private call: { child: ChildProcess; startedAt: number } | null = null;
  private retryAt = 0;
  private readonly spriteEnv: string | null;
  private readonly spawner: typeof spawn;
  private readonly now: () => number;

  constructor(spriteEnv: string | null, spawner: typeof spawn = spawn, now: () => number = Date.now) {
    this.spriteEnv = spriteEnv;
    this.spawner = spawner;
    this.now = now;
  }

  /** The Desk's welcome: whether the gateway's pool holds the lease from now on. */
  decide(pool: boolean): void {
    this.holder = pool ? "pool" : "box";
  }

  get pooled(): boolean {
    return this.holder === "pool";
  }

  update(busy: boolean): void {
    if (this.spriteEnv === null) return;
    if (this.call !== null) {
      if (this.now() - this.call.startedAt >= CALL_TIMEOUT_MS) this.call.child.kill("SIGKILL");
      return;
    }
    if (this.now() < this.retryAt) return;
    const action = leaseAction(busy, this.held, this.now(), this.holder);
    if (action === "none") return;
    const startedAt = this.now();
    const args = action === "hold" ? ["keep-awake", "--for", `${LEASE_MS / 60_000}m`] : ["keep-awake", "--release"];
    const child = this.spawner(this.spriteEnv, args, { stdio: ["ignore", "ignore", "pipe"] });
    const call = { child, startedAt };
    this.call = call;
    let stderr = "";
    child.stderr?.on("data", (chunk) => (stderr += chunk));
    const ended = (ok: boolean, why: string) => {
      if (this.call !== call) return;
      this.call = null;
      if (ok) {
        this.held = action === "hold" ? startedAt + LEASE_MS : "none";
        return;
      }
      this.held = "unknown";
      this.retryAt = this.now() + RETRY_MS;
      process.stderr.write(`awake: keep-awake ${action} failed: ${why}\n`);
    };
    child.on("error", (error) => ended(false, error.message));
    child.on("exit", (code, signal) => ended(code === 0, `exit ${code ?? signal}: ${stderr.trim()}`));
  }
}
