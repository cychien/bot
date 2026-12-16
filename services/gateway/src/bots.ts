// A bot's own Sprite, made and deleted over the Sprites HTTP API with the organization's token: forked from the
// template's checkpoint (services/sprites/template.py), handed its secrets and its job as its box starts, and deleted
// with its token.
import type { BotAnswer } from "./contract";
import type { Env } from "./env";
import { FOUNDER, type AccountId } from "./identity";
import { ledger } from "./ledger";
import { type BoxStart, machinePool } from "./machinepool";
import { SPRITES, spriteUrl } from "./machines/sprites";
import { SPRITES_API, SPRITES_API_BETA } from "./sprites";

/** A bot's id, which names its Sprite `bot-<id>` and its bot token. Short enough that the Sprite's `http` URL label,
 * `http--bot-<id>--default--<org>`, fits a host label. */
export const BOT_ID = /^[a-z0-9](?:-?[a-z0-9]){0,23}$/;
export const TEMPLATE_SPRITE = "bot-template";
const HOME = "/home/sprite";
const REMOTE = `${HOME}/.agents/sprites/remote.py`;
const STEP_TIMEOUT_MS = 120_000;

export const botSprite = (id: string) => `bot-${id}`;

/** How a bot's Sprite starts its box: `remote.py bot` writes the config and the secrets as the Sprite's own user (the
 * Sprites file API would write them as root). The pool adds BOT_TOKEN and BOT_JOB. */
export function boxStart(env: Env, sprite: string, url: string, bot: string): BoxStart {
  return {
    argv: ["python3", "-I", REMOTE, "bot", "--sprite", sprite, "--url", url, "--project", bot],
    env: {
      ...(env.CLAUDE_CODE_OAUTH_TOKEN ? { CLAUDE_CODE_OAUTH_TOKEN: env.CLAUDE_CODE_OAUTH_TOKEN } : {}),
      ...(env.OWNER_GIT_NAME && env.OWNER_GIT_EMAIL ? { BOT_GIT_NAME: env.OWNER_GIT_NAME, BOT_GIT_EMAIL: env.OWNER_GIT_EMAIL } : {}),
    },
    timeoutMs: STEP_TIMEOUT_MS,
  };
}

class Refused extends Error {}

async function sprites(env: Env, step: string, method: string, path: string, body?: BodyInit, type = "application/json"): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(`${env.SPRITES_API ?? SPRITES_API}${path}`, {
      method,
      body,
      headers: { authorization: `Bearer ${env.SPRITES_TOKEN}`, "content-type": type, "sprites-api-beta": SPRITES_API_BETA },
      signal: AbortSignal.timeout(STEP_TIMEOUT_MS),
    });
  } catch (error) {
    throw new Refused(`${step}: Sprites did not answer (${String(error)})`);
  }
  return response;
}

/** The answer's events, for the calls that stream NDJSON: an error can arrive as an event after a 200. */
async function events(response: Response, step: string): Promise<Record<string, unknown>[]> {
  const text = await response.text();
  const found = text
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => {
      try {
        return JSON.parse(line) as Record<string, unknown>;
      } catch {
        return { type: "error", error: { message: "an answer that is not JSON" } };
      }
    });
  if (!response.ok) throw new Refused(`${step}: Sprites answered ${response.status}${errorOf(found[0])}`);
  const failed = found.find((e) => e.type === "error");
  if (failed) throw new Refused(`${step}:${errorOf(failed)}`);
  return found;
}

function errorOf(event: Record<string, unknown> | undefined): string {
  const error = event?.error;
  if (error && typeof error === "object") {
    const e = error as Record<string, unknown>;
    return ` ${String(e.code ?? "")}${e.message ? `: ${String(e.message)}` : ""}`.trimEnd();
  }
  return typeof event?.message === "string" ? ` ${event.message}` : "";
}

export function missing(env: Env): string | null {
  const unset = (["SPRITES_TOKEN", "SPRITES_ORG", "BOT_TEMPLATE"] as const).filter((k) => !env[k]);
  return unset.length ? `The gateway has no ${unset.join(", ")}.` : null;
}

/** Every step is safe to run again, so a failed make is retried from the top: the token is issued anew (the old one
 * is revoked, as only its hash is kept), the fork is skipped when the Sprite is there, and the files are rewritten. */
export async function makeBot(env: Env, id: string, job: string): Promise<BotAnswer> {
  if (!BOT_ID.test(id)) return { error: "A bot's id is 1-24 lowercase letters, digits, and single dashes." };
  const unset = missing(env);
  if (unset) return { error: unset };
  const sprite = botSprite(id);
  try {
    const book = ledger(env);
    if ((await book.tokens()).some((t) => t.name === sprite)) await book.revokeToken(sprite);
    const token = await book.createToken(sprite);

    const found = await sprites(env, "reading the Sprite", "GET", `/sprites/${sprite}`);
    if (found.status === 404) {
      await found.body?.cancel();
      const fork = await sprites(
        env,
        "forking the template",
        "POST",
        `/sprites/${TEMPLATE_SPRITE}/fork`,
        JSON.stringify({ id: env.BOT_TEMPLATE, new_sprite_name: sprite, url_settings: { auth: "sprite" } }),
      );
      await events(fork, "forking the template");
    } else if (!found.ok) {
      await events(found, "reading the Sprite");
    } else {
      await found.body?.cancel();
    }

    const url = `https://http--${sprite}--default--${env.SPRITES_ORG}.sprites.app`;
    const exec = await sprites(
      env,
      "starting its box",
      "POST",
      `/sprites/${sprite}/exec`,
      JSON.stringify({
        argv: ["python3", "-I", REMOTE, "bot", "--sprite", sprite, "--url", url, "--project", id],
        // The step writes these as the Sprite's own user; the Sprites file API would write them as root.
        env: {
          BOT_TOKEN: token,
          ...(env.CLAUDE_CODE_OAUTH_TOKEN ? { CLAUDE_CODE_OAUTH_TOKEN: env.CLAUDE_CODE_OAUTH_TOKEN } : {}),
          BOT_JOB: job,
          ...(env.OWNER_GIT_NAME && env.OWNER_GIT_EMAIL ? { BOT_GIT_NAME: env.OWNER_GIT_NAME, BOT_GIT_EMAIL: env.OWNER_GIT_EMAIL } : {}),
        },
        timeout_ms: STEP_TIMEOUT_MS,
        stream: false,
      }),
    );
    const done = (await events(exec, "starting its box")).find((e) => e.type === "exec");
    if (!done || done.exit_status !== 0) {
      const said = String(done?.stderr ?? done?.stdout ?? "").trim().slice(-300);
      throw new Refused(`starting its box: exit ${String(done?.exit_status ?? "unknown")}${said ? `: ${said}` : ""}`);
    }
    return { ok: true };
  } catch (error) {
    if (!(error instanceof Refused)) throw error;
    console.log(JSON.stringify({ "event.name": "gateway.bot_make_failed", sprite, message: error.message }));
    return { error: error.message };
  }
}

/** A bot's Sprite: one the client made (`bot-<id>`, or a spare the pool gave it, `spare-<id>`), or a repository's
 * project Sprite (`project-<id>`). */
const BOT_SPRITE = new RegExp(`^(?:bot|project|spare)-${BOT_ID.source.slice(1, -1)}$`);

/** The token goes first, so nothing the Sprite still runs can act once its delete is under way. */
export async function deleteBot(env: Env, sprite: string, account: AccountId = FOUNDER): Promise<BotAnswer> {
  if (!BOT_SPRITE.test(sprite)) return { error: "A bot's Sprite is bot-<id>, spare-<id>, or project-<id>." };
  if (!env.SPRITES_TOKEN) return { error: "The gateway has no SPRITES_TOKEN." };
  if (account === FOUNDER) await ledger(env).revokeToken(sprite);
  const origin = env.SPRITES_ORG ? spriteUrl(env.SPRITES_ORG, sprite) : null;
  if (origin) await machinePool(env).leave({ provider: SPRITES, cell: env.SPRITES_ORG!, name: sprite, origin });
  try {
    const answer = await sprites(env, "deleting the Sprite", "DELETE", `/sprites/${sprite}`);
    if (answer.status === 404) {
      await answer.body?.cancel();
      return { ok: true };
    }
    await events(answer, "deleting the Sprite");
    return { ok: true };
  } catch (error) {
    if (!(error instanceof Refused)) throw error;
    return { error: error.message };
  }
}
