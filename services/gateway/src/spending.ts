// What the ledger charged, read back for the owner's `/usage`. Model usage and call counts are telemetry's; the ledger
// is the only place that knows reservations not yet settled, so spend is read here and nowhere else.
import { FOUNDER } from "./identity";
import type { GrantView, SpendRange, Spending } from "./contract";
import type { Env } from "./env";
import { ledger } from "./ledger";

export async function spending(env: Env, range: SpendRange, account = FOUNDER): Promise<Spending> {
  const book = ledger(env, account);
  const spent = await book.spentBetween(range.since, range.until);
  const grants = await book.openGrants();
  return {
    spentUsd: spent.free + spent.grant + spent.ticket,
    byVia: { grant: spent.grant, ticket: spent.ticket },
    grants: grants.map((g) => ({ id: g.id, status: g.status as GrantView["status"], capUsd: g.cap_usd, spentUsd: g.spent_usd })),
  };
}
