// Companion: one per ticket, for the way from a bot's machine to its owner's computer, where the Bucky app runs (apps/mac).
// What passes is the box's to say (box/src/companion/mux.ts).
import type { Env } from "./env";
import { Pairing } from "./pairing";
import { newTicket } from "./terminal";

export function companion(env: Env, ticket: string): DurableObjectStub<Companion> {
  return env.COMPANIONS.get(env.COMPANIONS.idFromName(ticket), { locationHint: "enam" });
}

export const newCompanionTicket = () => newTicket("tc");

export class Companion extends Pairing {}
