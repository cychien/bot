import type { AutomationCardData } from "../../src/automations";
import { moment, momentWithin } from "./ago";

export type Shown = Omit<AutomationCardData, "key">;

export function automationLine({ on, when, at, timezone }: Shown, now: number, here = Intl.DateTimeFormat().resolvedOptions().timeZone): string {
  if (on === "once") return `Once${at === null ? "" : ` · ${moment(at, now)}`}`;
  return [at !== null && `Until ${momentWithin(at, now)}`, when, timezone !== here && timezone].filter(Boolean).join(" · ");
}
