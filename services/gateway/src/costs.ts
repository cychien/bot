// What the machines of each account cost in a month, beside the compute time it was charged: the owner's evidence when
// setting prices. Nobody is charged by it.
import { allAccounts } from "./directory";
import type { Env } from "./env";
import { ledger } from "./ledger";
import { machinePool } from "./machinepool";
import { type BotCost, type Span, monthOf } from "./meter";
import { eachOf } from "./util";

export interface CostReport {
  month: Span;
  /** Whether anything is recorded before the month, and after it. */
  earlier: boolean;
  later: boolean;
  /** The part of the month whose costs are recorded; null when none is. */
  recorded: Span | null;
  /** What machines that belong to no bot cost in the month. */
  unownedUsd: number;
  accounts: { name: string; bots: BotCost[] }[];
}

/** The month that `YYYY-MM` names, or the one that holds `now`. */
export function monthNamed(text: string | null, now: number): Span {
  return monthOf(/^\d{4}-(0[1-9]|1[0-2])$/.test(text ?? "") ? Date.parse(`${text}-01T00:00:00Z`) : now);
}

export async function costReport(env: Env, month: Span): Promise<CostReport> {
  const { start, end, unownedUsd } = (await machinePool(env).recordedCosts(month.start, month.end)) ?? { start: month.end, end: month.start, unownedUsd: 0 };
  const recorded = { start: Math.max(month.start, start), end: Math.min(month.end, end) };
  const around = { month, earlier: start < month.start, later: end > month.end };
  if (recorded.start >= recorded.end) return { ...around, recorded: null, unownedUsd: 0, accounts: [] };
  const accounts = await eachOf(await allAccounts(env), async ({ id, name }) => ({ name, bots: await ledger(env, id).costs(recorded.start, recorded.end) }));
  return { ...around, recorded, unownedUsd, accounts: accounts.filter(({ bots }) => bots.length > 0) };
}
