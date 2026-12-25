import type { PlanView } from "../../../gateway/src/meter";

/** What the account just paid for at Polar, whose page led back here. */
export interface Purchase {
  what: "plus" | "hours";
  checkout: string | null;
}

export function purchaseIn(search: string): Purchase | null {
  const query = new URLSearchParams(search);
  const what = query.get("bought");
  return what === "plus" || what === "hours" ? { what, checkout: query.get("checkout") } : null;
}

/** Whether the purchase counts by now: Polar tells the gateway of the payment on its own, so it can come after the buyer. */
export function counted(view: PlanView, { what, checkout }: Purchase): boolean {
  return what === "plus" ? view.plan === "plus" : checkout !== null && view.credited.includes(checkout);
}
