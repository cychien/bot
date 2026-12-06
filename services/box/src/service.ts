// Keeping the daemon running on a project Sprite: a Sprite service, which Sprites restart on every wake, so the
// doorbell answers as soon as the Sprite does. The box runs nowhere else.
import type { BoxConfig } from "./config.ts";

/** The Sprite service: `sprite-env services create box --cmd "node <main> run"`, with the service environment holding
 * BOT_TOKEN and CLAUDE_CODE_OAUTH_TOKEN (written by services/sprites at provisioning, never baked into a template, and
 * never logged), and the HTTP port routed to `hold.doorbellPort`. */
export function spriteService(node: string, main: string, config: BoxConfig): string[] {
  throw new Error("not implemented");
}

/** Install the service, replacing an earlier one. Returns what it did, in a sentence. */
export async function install(config: BoxConfig): Promise<string> {
  throw new Error("not implemented");
}

export async function uninstall(): Promise<string> {
  throw new Error("not implemented");
}
