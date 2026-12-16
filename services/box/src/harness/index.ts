// The harnesses this machine has, by id. The supervisor asks here and nowhere else.
import { spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import type { HarnessId } from "../../../chat/src/wire.ts";
import type { BoxConfig } from "../config.ts";
import { ClaudeHarness } from "./claude.ts";
import { CodexHarness } from "./codex.ts";
import type { Harness } from "./harness.ts";

function runnable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Whether `command` names a program this machine can run: a path, or a name found on PATH. */
export function installed(command: string, env: NodeJS.ProcessEnv): boolean {
  if (isAbsolute(command) || command.includes("/")) return runnable(command);
  return (env.PATH ?? "").split(delimiter).some((dir) => dir !== "" && runnable(join(dir, command)));
}

/** Claude Code always, since every bot has run on it; Codex only where its binary is installed. */
export function harnesses(config: BoxConfig, spawner: typeof spawn = spawn, now: () => number = Date.now, env: NodeJS.ProcessEnv = process.env): ReadonlyMap<HarnessId, Harness> {
  const found = new Map<HarnessId, Harness>([["claude", new ClaudeHarness(config, spawner, now, env)]]);
  if (installed(config.codex, env)) found.set("codex", new CodexHarness(config, spawner, now, env));
  return found;
}
