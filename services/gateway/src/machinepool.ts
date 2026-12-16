// The machine pool: one Durable Object for the whole service, the single decider of every capacity question. Creates
// and wakes from every account's Desk meet here, so two creates never claim one cell's last place and two wakes never
// take one last slot. It also owns each machine's keep-awake lease, its suspend, and the awake stretches the meter
// bills, because none of those may be decided on the machine. Its rules are pool.ts's.
//
// This class ships first with no caller (spec.md Rollout safety: a new class's migration lands in an inert deploy),
// and the next deploy gives it its tables and its callers.
import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";

export class MachinePool extends DurableObject<Env> {}

/** The one pool, placed near the machines ("enam"), like the Desks. */
export function machinePool(env: Env): DurableObjectStub<MachinePool> {
  return env.POOL.get(env.POOL.idFromName("pool"), { locationHint: "enam" });
}
