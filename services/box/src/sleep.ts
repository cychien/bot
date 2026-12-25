// What the box is doing, as it tells a Desk whose machine the gateway's pool holds. Information only: the pool decides
// whether the Sprite stays awake, from the Desk's report.
import type { BusyReason } from "../../chat/src/wire.ts";

export interface Doing {
  /** A session has a turn in flight or waiting, a background task still running, or worktrees being looked after. */
  session: boolean;
  land: boolean;
  library: boolean;
  settings: boolean;
  check: boolean;
}

export function busyWhy(doing: Doing): BusyReason[] {
  const why: BusyReason[] = [];
  if (doing.session) why.push("session");
  if (doing.land) why.push("land");
  if (doing.library) why.push("library");
  if (doing.settings) why.push("settings");
  if (doing.check) why.push("check");
  return why;
}

export function sameWhy(a: readonly BusyReason[] | null, b: readonly BusyReason[]): boolean {
  return a !== null && a.length === b.length && a.every((w, i) => w === b[i]);
}
