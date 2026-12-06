// Keeping the daemon running on a project Sprite: a Sprite service, which Sprites restart on every wake, so the
// doorbell answers as soon as the Sprite does. The box runs nowhere else.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { BoxConfig } from "./config.ts";

const run = promisify(execFile);

export const SERVICE = "box";

/** The secrets the service's environment carries, by model auth: the bot token always, then the model credential. */
export function serviceSecrets(config: BoxConfig): string[] {
  return ["BOT_TOKEN", config.modelAuth.kind === "subscription" ? "CLAUDE_CODE_OAUTH_TOKEN" : config.modelAuth.keyEnv];
}

/** The Sprite service: `sprite-env services create box --cmd <node> --args <main>,run`, with the service environment
 * holding the secrets (from `env`, the environment `install` runs in, written there by services/sprites at
 * provisioning; never baked into a template, and never logged), and the Sprite's URL routed to `hold.doorbellPort`,
 * so a request to it starts the service if it is not running. */
export function spriteService(node: string, main: string, config: BoxConfig, env: NodeJS.ProcessEnv): string[] {
  const pairs = serviceSecrets(config).map((name) => {
    const value = env[name];
    if (!value) throw new Error(`${name} is not set; the box service needs it`);
    if (/[,\s]/.test(value)) throw new Error(`${name} holds a comma or whitespace, which sprite-env --env cannot carry`);
    return `${name}=${value}`;
  });
  return [
    "sprite-env",
    "services",
    "create",
    SERVICE,
    "--cmd",
    node,
    "--args",
    `${main},run`,
    "--dir",
    config.project.dir,
    "--env",
    pairs.join(","),
    "--http-port",
    String(config.hold.doorbellPort),
    "--no-stream",
  ];
}

/** Install the service, replacing an earlier one. Returns what it did, in a sentence. */
export async function install(config: BoxConfig, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const argv = spriteService(process.execPath, new URL("./main.ts", import.meta.url).pathname, config, env);
  await run("sprite-env", ["services", "delete", SERVICE]).catch(() => undefined);
  try {
    await run(argv[0]!, argv.slice(1));
  } catch (error) {
    // execFile's message repeats the argument list, secrets included.
    const code = (error as { code?: unknown }).code;
    throw new Error(`sprite-env services create failed (${String(code)})`);
  }
  return `Installed the ${SERVICE} service for ${config.project.name} on ${config.sprite}, answering the doorbell on port ${config.hold.doorbellPort}.`;
}

export async function uninstall(): Promise<string> {
  try {
    await run("sprite-env", ["services", "delete", SERVICE]);
    return `Removed the ${SERVICE} service.`;
  } catch {
    return `There was no ${SERVICE} service to remove.`;
  }
}
