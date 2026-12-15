// Putting land's gate on a repository from a bot's Sprite, where the owner has no `gh` login. The owner types
// `/land-setup <owner>/<name>` in the chat client; the Desk, which alone sees what the owner typed, records a permit for
// that bot and repository (`permitSetup`). Within SETUP_PERMIT_TTL_MS the bot may then ask for:
//   POST /v1/github/setup-token     {repo}            -> one SETUP_PERMISSIONS token, only while the repository is not gated
//   POST /v1/github/deploy-secrets  {repo, provider}  -> the gateway stores the provider's deploy credentials as repository
//                                                        secrets itself; the credentials never leave it
// A gate that stands is never changed here: once a repository is gated, a change to its gate is a pull request the owner
// reviews, as land holds any change to `.github/land.json` or a workflow.
import nacl from "tweetnacl";
import { blake2b } from "@noble/hashes/blake2.js";
import type { Level, Refusal } from "./contract";
import type { Env } from "./env";
import { GitHubFailure, SETUP_PERMISSIONS, aim, appJwt, expect, gate, github, installation, installationToken, mint, repoName, type RepoName } from "./github";
import { ledger } from "./ledger";
import { recordCall } from "./telemetry";
import { AGENT_HEADER, SESSION_HEADER, json } from "./util";

/** `/land-setup <owner>/<name>` as the owner typed it, or null. */
export function setupCommand(text: string): RepoName | null {
  const match = /^\/land-setup\s+(\S+)\s*$/.exec(text.trim());
  return match ? repoName(match[1]) : null;
}

export const DEPLOY_PROVIDERS = ["cloudflare"] as const;
export type DeployProvider = (typeof DEPLOY_PROVIDERS)[number];

/** The repository secrets each provider's deploy workflow reads, from the gateway's own secrets; null when one is unset. */
function deploySecrets(env: Env, provider: DeployProvider): Record<string, string> | null {
  if (provider === "cloudflare") {
    return env.CLOUDFLARE_DEPLOY_TOKEN && env.CLOUDFLARE_ACCOUNT_ID
      ? { CLOUDFLARE_API_TOKEN: env.CLOUDFLARE_DEPLOY_TOKEN, CLOUDFLARE_ACCOUNT_ID: env.CLOUDFLARE_ACCOUNT_ID }
      : null;
  }
  return null;
}

/** GitHub's encryption of a secret: a libsodium sealed box to the repository's public key. */
export function seal(value: string, publicKey: string): string {
  const recipient = Uint8Array.from(atob(publicKey), (c) => c.charCodeAt(0));
  const ephemeral = nacl.box.keyPair();
  const nonce = blake2b(new Uint8Array([...ephemeral.publicKey, ...recipient]), { dkLen: nacl.box.nonceLength });
  const boxed = nacl.box(new TextEncoder().encode(value), nonce, recipient, ephemeral.secretKey);
  return btoa(String.fromCharCode(...ephemeral.publicKey, ...boxed));
}

type Asked = { repo: RepoName; provider?: DeployProvider };

function parse(body: unknown, withProvider: boolean): Asked | string {
  if (!body || typeof body !== "object" || Array.isArray(body)) return "The body must be an object.";
  const b = body as Record<string, unknown>;
  const allowed = withProvider ? ["repo", "provider"] : ["repo"];
  const extra = Object.keys(b).filter((key) => !allowed.includes(key));
  if (extra.length) return `Unknown field ${extra.join(", ")}: this route takes only ${allowed.join(", ")}.`;
  const repo = repoName(b.repo);
  if (!repo) return "repo must be one GitHub repository as <owner>/<name>.";
  if (!withProvider) return { repo };
  if (!(DEPLOY_PROVIDERS as readonly unknown[]).includes(b.provider)) return `provider must be one of ${DEPLOY_PROVIDERS.join(", ")}.`;
  return { repo, provider: b.provider as DeployProvider };
}

function slugOf(repo: RepoName): string {
  return `${repo.owner}/${repo.name}`;
}

function unpermitted(repo: RepoName): Refusal {
  return {
    status: 403,
    error: "not_permitted",
    message: `The owner has not asked this bot to set up ${slugOf(repo)}: they type \`/land-setup ${slugOf(repo)}\` in the chat client, which lets this bot do it for an hour.`,
  };
}

export interface SetupMinted {
  token: string;
  expires_at: string;
  bot: string;
  repo: string;
  permissions: Readonly<Record<string, Level>>;
  /** The land relay's URL, or null when the gateway names none. */
  relay: string | null;
}

/** The setup token, or why not: the owner's permit, the App installed, and no gate standing. */
export async function setupToken(env: Env, machine: string, repo: RepoName, now: number): Promise<SetupMinted | Refusal> {
  if (!(await ledger(env).setupPermitted(machine, slugOf(repo), now))) return unpermitted(repo);
  const read = await installationToken(env, { repo, access: "read" }, now);
  if ("error" in read) return read;
  const checked = await gate(repo, read.token);
  if (!checked.reason) {
    return {
      status: 409,
      error: "already_gated",
      message: `${slugOf(repo)} is gated already, so setup changes nothing here: change its gate with a pull request the owner reviews.`,
    };
  }
  const jwt = await appJwt(env, now);
  const found = await installation(repo, jwt);
  if (!found) return { status: 404, error: "not_installed", message: `The land App is not installed on ${slugOf(repo)}.` };
  const token = await mint(found.id, repo, "setup", jwt, checked.repoId);
  return { token: token.token, expires_at: token.expires_at, bot: found.bot, repo: slugOf(repo), permissions: SETUP_PERMISSIONS, relay: env.LAND_RELAY_URL || null };
}

/** Stores `provider`'s deploy credentials as `repo`'s Actions secrets; the names it set, or why not. */
export async function storeDeploySecrets(env: Env, machine: string, repo: RepoName, provider: DeployProvider, now: number): Promise<{ set: string[] } | Refusal> {
  if (!(await ledger(env).setupPermitted(machine, slugOf(repo), now))) return unpermitted(repo);
  const secrets = deploySecrets(env, provider);
  if (!secrets) {
    return { status: 503, error: "not_configured", message: `The gateway holds no ${provider} deploy credentials yet; the owner sets them once on the gateway.` };
  }
  const installed = await installationToken(env, { repo, access: "read" }, now);
  if ("error" in installed) return installed;
  const jwt = await appJwt(env, now);
  const found = await installation(repo, jwt);
  if (!found) return { status: 404, error: "not_installed", message: `The land App is not installed on ${slugOf(repo)}.` };
  const token = (await mint(found.id, repo, "secrets", jwt)).token;
  const base = `/repos/${slugOf(repo)}/actions/secrets`;
  const key = await expect<{ key_id: string; key: string }>(await github(`${base}/public-key`, token), "secrets public key");
  for (const [name, value] of Object.entries(secrets)) {
    const response = await github(`${base}/${name}`, token, { method: "PUT", body: { encrypted_value: seal(value, key.key), key_id: key.key_id } });
    if (!response.ok) throw new GitHubFailure(response.status, `GitHub refused secret ${name}: HTTP ${response.status}`);
  }
  return { set: Object.keys(secrets) };
}

async function answer<T extends object>(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  machine: string,
  operation: string,
  withProvider: boolean,
  run: (asked: Asked, now: number) => Promise<T | Refusal>,
): Promise<Response> {
  aim(env);
  const started = Date.now();
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json({ error: "invalid_json", message: "The body must be JSON." }, 400);
  }
  const asked = parse(body, withProvider);
  if (typeof asked === "string") return json({ error: "invalid_params", message: asked }, 400);
  let result: T | Refusal;
  try {
    result = await run(asked, started);
  } catch (error) {
    if (!(error instanceof GitHubFailure)) throw error;
    result = { status: 502, error: error.status === null ? "upstream_unreachable" : "upstream_error", message: error.message };
  }
  const refused = "error" in result ? (result as Refusal) : null;
  recordCall(env, ctx, {
    machine,
    session: request.headers.get(SESSION_HEADER),
    agent: request.headers.get(AGENT_HEADER),
    operation,
    provider: "github",
    subject: slugOf(asked.repo),
    via: "free",
    estimateUsd: 0,
    chargedUsd: null,
    ok: !refused,
    status: refused ? refused.status : 200,
    started,
  });
  const headers = { "cache-control": "no-store" };
  return refused ? json({ error: refused.error, message: refused.message }, refused.status, headers) : json(result, 200, headers);
}

export function setupTokenRoute(request: Request, env: Env, ctx: ExecutionContext, machine: string): Promise<Response> {
  return answer(request, env, ctx, machine, "setup-token", false, (asked, now) => setupToken(env, machine, asked.repo, now));
}

export function deploySecretsRoute(request: Request, env: Env, ctx: ExecutionContext, machine: string): Promise<Response> {
  return answer(request, env, ctx, machine, "deploy-secrets", true, (asked, now) => storeDeploySecrets(env, machine, asked.repo, asked.provider!, now));
}
