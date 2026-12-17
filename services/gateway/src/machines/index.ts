// The providers this deployment has, by id. A second provider is one more entry here and nothing else (A22).
import type { Env } from "../env";
import type { MachineProvider, ProviderId } from "../machine";
import { type CellToken, SPRITES, SpriteProvider } from "./sprites";

/** A provider's name as people see it. */
export function providerName(id: ProviderId): string {
  if (id === SPRITES) return "Fly Sprites";
  return id;
}

export function provider(env: Env, id: ProviderId, token: CellToken): MachineProvider {
  if (id === SPRITES) return new SpriteProvider(env, token);
  throw new Error(`No machine provider ${id}`);
}
