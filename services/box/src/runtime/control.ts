import type { SessionRef } from "../../../chat/src/wire.ts";
import type { Cli } from "./release.ts";

export interface Offer {
  revision: number;
  box: boolean;
  changed: Cli[];
  paths: Record<Cli, string>;
}

export type Command =
  | { t: "identity"; token: string }
  | { t: "offer"; offer: Offer | null }
  | { t: "approve"; revision: number }
  | { t: "serve" }
  | { t: "ring"; warm: SessionRef | null };

export type Answer =
  | { t: "ready" | "online" | "identity" }
  | { t: "confirm" | "applied" | "drained" | "rejected"; revision: number };

export const SWITCH_EXIT = 75;
