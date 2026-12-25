// What the Bucky app on the owner's computer (apps/mac) and the Desk tell each other.
import { type Lent, lent } from "./wire.ts";

export interface ComputerFrame {
  t: "computer";
  /** The app's own, made once on each computer. */
  id: string;
  name: string;
  /** What the owner lends the bots from this computer. */
  lends: Lent[];
  /** False while it keeps that back for now, as on a phone's hotspot. */
  ready: boolean;
}

/** Something to tell the owner, which opens `url` in the app. */
export interface Notice {
  bot: string;
  title: string;
  body: string;
  url: string;
  /** A later notice with the same tag takes this one's place. */
  tag?: string;
}

/** The bot whose machine wants something. */
export interface Caller {
  /** What this computer keeps for the bot goes by it. No other bot ever has it, not even a later one of the same name. */
  key: string;
  /** What the owner's devices know it by. */
  id: string;
  name: string;
}

export type ToComputer =
  /** A bot's machine wants what this computer lends: dial the Companion at `ticket`. */
  | { t: "companion"; ticket: string; wants: Lent; bot: Caller }
  | ({ t: "notice" } & Notice)
  /** The owner had this computer forgotten from another device. It lends nothing until they turn that on again. */
  | { t: "forgotten" };

/** A computer as the owner's devices show it. */
export interface ComputerView {
  id: string;
  name: string;
  lends: Lent[];
  here: boolean;
  seenAt: number;
}

const NAME_LIMIT = 64;

export function parseComputerFrame(data: string): ComputerFrame | null {
  let f: Record<string, unknown> | null;
  try {
    f = JSON.parse(data) as Record<string, unknown> | null;
  } catch {
    return null;
  }
  if (f?.t !== "computer" || typeof f.id !== "string" || !/^[a-f0-9-]{36}$/.test(f.id) || typeof f.name !== "string") return null;
  const lends = lent(f.lends);
  const name = f.name.trim().slice(0, NAME_LIMIT);
  return lends && name && typeof f.ready === "boolean" ? { t: "computer", id: f.id, name, lends, ready: f.ready } : null;
}
