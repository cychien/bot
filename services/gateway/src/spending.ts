// What the ledger charged, read back for the owner's `/usage`. Model usage and call counts are telemetry's; the ledger
// is the only place that knows reservations not yet settled, so spend is read here and nowhere else.
import type { SpendRange, Spending } from "./contract";
import type { Env } from "./env";

export async function spending(env: Env, range: SpendRange): Promise<Spending> {
  // spent: ledger(env).spentBetween(since, until), split by via; grants: ledger(env).openGrants()
  throw new Error("not implemented");
}
