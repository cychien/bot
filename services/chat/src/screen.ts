// Screen: one per ticket, for one look of the owner at a bot's screen. It carries VNC, and text frames beside it: how far
// the machine is, to the device, and what fits the device, to the box.
import type { Env } from "./env";
import { Pairing } from "./pairing";
import { newTicket } from "./terminal";
import { screenDevice } from "./wire";

export function screen(env: Env, ticket: string): DurableObjectStub<Screen> {
  return env.SCREENS.get(env.SCREENS.idFromName(ticket), { locationHint: "enam" });
}

export const newScreenTicket = () => newTicket("ts");

export class Screen extends Pairing {
  protected override keeps(said: string): boolean {
    return screenDevice(said) !== null;
  }
}
