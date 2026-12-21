import type { Env } from "./env";
import type { BoxStart } from "./machinepool";

/** A bot's id, which names its Sprite `bot-<id>` and its bot token. Short enough that the Sprite's `http` URL label,
 * `http--bot-<id>--default--<org>`, fits a host label. */
export const BOT_ID = /^[a-z0-9](?:-?[a-z0-9]){0,23}$/;
const HOME = "/home/sprite";
const REMOTE = `${HOME}/.agents/sprites/remote.py`;
const STEP_TIMEOUT_MS = 120_000;

/** How a bot's Sprite starts its box: `remote.py bot` writes the config and the secrets as the Sprite's own user (the
 * Sprites file API would write them as root). The pool adds BOT_TOKEN. */
export function boxStart(env: Env, sprite: string, url: string, bot: string): BoxStart {
  return {
    argv: ["python3", "-I", REMOTE, "bot", "--sprite", sprite, "--url", url, "--project", bot],
    env: {
      ...(env.MACHINE_SESSIONS !== "1" && env.CLAUDE_CODE_OAUTH_TOKEN ? { CLAUDE_CODE_OAUTH_TOKEN: env.CLAUDE_CODE_OAUTH_TOKEN } : {}),
      ...(env.OWNER_GIT_NAME && env.OWNER_GIT_EMAIL ? { BOT_GIT_NAME: env.OWNER_GIT_NAME, BOT_GIT_EMAIL: env.OWNER_GIT_EMAIL } : {}),
    },
    timeoutMs: STEP_TIMEOUT_MS,
  };
}

export function missing(env: Env): string | null {
  const unset = (["SPRITES_TOKEN", "SPRITES_ORG", "BOT_TEMPLATE"] as const).filter((k) => !env[k]);
  return unset.length ? `The gateway has no ${unset.join(", ")}.` : null;
}
