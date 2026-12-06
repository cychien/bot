// Keeping the daemon running: a LaunchAgent on the laptop (as the land runner's service.py does, with the login
// shell's PATH captured at install), a Sprite service on the cloud box (restarted on every wake), systemd elsewhere.
import type { BoxConfig } from "./config.ts";

export type Platform = { kind: "launchd" } | { kind: "sprite" } | { kind: "systemd" };

/** launchd on macOS; sprite when `sprite-env` is on PATH; systemd otherwise. */
export function detectPlatform(): Platform {
  throw new Error("not implemented");
}

/** The LaunchAgent `com.skills.box`: RunAtLoad, KeepAlive, the login shell's PATH, `node <repo>/box/src/main.ts run`,
 * logs under ~/.agents/box/logs. The leftovers skill already treats a launchd job as a service, not an orphan. */
export function launchdPlist(node: string, main: string, pathEnv: string, home: string): string {
  throw new Error("not implemented");
}

/** The Sprite service: `sprite-env services create box --cmd "node <main> run"`, with the service environment holding
 * CLAUDE_CODE_OAUTH_TOKEN, SKILLS_GATEWAY_URL, SKILLS_GATEWAY_TOKEN, and the doorbell secret. Services restart when the
 * Sprite wakes, which is what makes the doorbell answer. */
export function spriteService(node: string, main: string): string[] {
  throw new Error("not implemented");
}

/** Install for the platform, replacing an earlier install (bootout, write, bootstrap with retries, roll back on
 * failure, as land_lib/service.py does). Returns what it did, in a sentence. */
export async function install(platform: Platform, config: BoxConfig): Promise<string> {
  throw new Error("not implemented");
}

export async function uninstall(platform: Platform): Promise<string> {
  throw new Error("not implemented");
}
