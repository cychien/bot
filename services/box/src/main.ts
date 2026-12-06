#!/usr/bin/env node
// box: runs Claude Code sessions for the owner's chat bot on this machine.
//
//   node box/src/main.ts run          the daemon (what the service runs)
//   node box/src/main.ts install      LaunchAgent (macOS), Sprite service, or systemd unit
//   node box/src/main.ts status       config, link, hot sessions, journal backlog
//   node box/src/main.ts uninstall
//
// Configuration: ~/.agents/box/config.json (config.ts). Same code on the laptop and the cloud box.
import { homedir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "./config.ts";
import { DeskLink, Doorbell, holdAction } from "./link.ts";
import { Journal } from "./journal.ts";
import { detectPlatform, install, uninstall } from "./service.ts";
import { Supervisor } from "./supervisor.ts";

export const TICK_MS = 1000;

/** The daemon. One per machine (an exclusive lock on ~/.agents/box/box.lock, as the runner's only_runner).
 *
 *   config = loadConfig(process.env, home); journal = Journal.open(join(home, "journal.jsonl"))
 *   link = new DeskLink(config, journal, () => supervisor.sessions(), {
 *     frame: f => turn -> supervisor.turn(f) | stop -> supervisor.stop(f.session) | welcome -> (limit noted),
 *     opened: () => {} })
 *   supervisor = new Supervisor(config, journal, link); supervisor.recover()
 *   doorbell = hold.kind === "while-busy" ? new Doorbell(port, env[secretEnv],
 *     warm => { rangAt = now; link.dial(); warm && supervisor.warm(warm) }) : null
 *   every TICK_MS: supervisor.reap(); act on holdAction(config.hold, { open, busy, hot, lastActivity, rangAt }, now)
 *   SIGTERM: link.hangUp(); await supervisor.shutdown(); journal.compact(); exit 0 */
export async function run(home: string): Promise<never> {
  throw new Error("not implemented");
}

async function main(argv: string[]): Promise<number> {
  const home = join(homedir(), ".agents", "box");
  const command = argv[0] ?? "run";
  if (command === "run") await run(home);
  if (command === "install") console.log(await install(detectPlatform(), loadConfig(process.env, home)));
  else if (command === "uninstall") console.log(await uninstall(detectPlatform()));
  else if (command === "status") throw new Error("not implemented");
  else {
    console.error("usage: box run | install | status | uninstall");
    return 2;
  }
  return 0;
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
