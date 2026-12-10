// The Fly token of the previews organization, for the land-preview workflow. Like an installation token it hands a
// credential out, so what bounds it is decided here: the caller is never a machine token but a GitHub Actions run, proved
// by the run's own OIDC token, and only a run of land-preview.yml on the default branch of a repository the land App is
// installed on gets it. A pull request cannot change that workflow or its default-branch copy without the owner.
import type { Env } from "./env";
import { installedRepository, repoName } from "./github";
import { recordCall } from "./telemetry";
import { json } from "./util";

export const ACTIONS_ISSUER = "https://token.actions.githubusercontent.com";
export const PREVIEW_WORKFLOW = ".github/workflows/land-preview.yml";
const JWKS_TTL_MS = 3600_000;
const SKEW_S = 60;

let jwks: { at: number; keys: (JsonWebKey & { kid?: string })[] } | null = null;

interface Claims {
  iss?: unknown;
  aud?: unknown;
  exp?: unknown;
  nbf?: unknown;
  repository?: unknown;
  repository_id?: unknown;
  job_workflow_ref?: unknown;
}

type Answer = { status: number; error?: string; message?: string; token?: string };

class Refused extends Error {
  constructor(
    readonly status: number,
    readonly error: string,
    message: string,
  ) {
    super(message);
  }
}

function decode(part: string): Uint8Array {
  const padded = part.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((part.length + 3) % 4);
  return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
}

async function signingKeys(refresh: boolean): Promise<(JsonWebKey & { kid?: string })[]> {
  if (!refresh && jwks && Date.now() - jwks.at < JWKS_TTL_MS) return jwks.keys;
  let response: Response;
  try {
    response = await fetch(`${ACTIONS_ISSUER}/.well-known/jwks`);
  } catch (error) {
    throw new Refused(502, "upstream_unreachable", `GitHub's OIDC keys did not answer: ${String(error)}`);
  }
  if (!response.ok) throw new Refused(502, "upstream_error", `GitHub's OIDC keys answered ${response.status}`);
  jwks = { at: Date.now(), keys: ((await response.json()) as { keys?: (JsonWebKey & { kid?: string })[] }).keys ?? [] };
  return jwks.keys;
}

/** The claims of a GitHub Actions OIDC token issued for `audience`, once its signature, issuer, audience, and lifetime hold. */
export async function actionsClaims(token: string, audience: string, now: number): Promise<Claims> {
  const parts = token.split(".");
  if (parts.length !== 3 || parts.some((part) => !part)) throw new Refused(401, "invalid_identity", "The bearer is not a JWT.");
  let header: { alg?: unknown; kid?: unknown };
  let claims: Claims;
  let signature: Uint8Array;
  try {
    header = JSON.parse(new TextDecoder().decode(decode(parts[0])));
    claims = JSON.parse(new TextDecoder().decode(decode(parts[1])));
    signature = decode(parts[2]);
  } catch {
    throw new Refused(401, "invalid_identity", "The bearer is not a JWT.");
  }
  const isObject = (value: unknown) => typeof value === "object" && value !== null && !Array.isArray(value);
  if (!isObject(header) || !isObject(claims)) throw new Refused(401, "invalid_identity", "The bearer is not a JWT.");
  if (header.alg !== "RS256") throw new Refused(401, "invalid_identity", "The token is not signed with RS256.");
  const find = (keys: (JsonWebKey & { kid?: string })[]) => keys.find((key) => key.kid === header.kid);
  const jwk = find(await signingKeys(false)) ?? find(await signingKeys(true));
  if (!jwk) throw new Refused(401, "invalid_identity", "The token was signed with a key GitHub does not publish.");
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const valid = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, signature, new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
  if (!valid) throw new Refused(401, "invalid_identity", "The token's signature is invalid.");
  if (claims.iss !== ACTIONS_ISSUER) throw new Refused(401, "invalid_identity", "The token was not issued by GitHub Actions.");
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!audiences.includes(audience)) throw new Refused(401, "invalid_identity", `The token's audience is not ${audience}.`);
  const seconds = Math.floor(now / 1000);
  if (typeof claims.exp !== "number" || claims.exp + SKEW_S < seconds) throw new Refused(401, "invalid_identity", "The token expired.");
  if (typeof claims.nbf === "number" && claims.nbf - SKEW_S > seconds) throw new Refused(401, "invalid_identity", "The token is not valid yet.");
  return claims;
}

async function decide(request: Request, env: Env, audience: string, now: number, subject: { repo: string }): Promise<Answer> {
  if (!env.FLY_PREVIEW_TOKEN) return { status: 503, error: "not_configured", message: "The gateway holds no Fly token; set FLY_PREVIEW_TOKEN." };
  const bearer = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "");
  if (!bearer) return { status: 401, error: "invalid_identity", message: "Send the run's GitHub Actions OIDC token: Authorization: Bearer <token>." };
  const claims = await actionsClaims(bearer[1], audience, now);
  const repo = repoName(claims.repository);
  if (!repo) throw new Refused(401, "invalid_identity", "The token names no repository.");
  subject.repo = `${repo.owner}/${repo.name}`;
  const found = await installedRepository(env, repo, now);
  if ("error" in found) {
    return found.error === "not_installed" ? { status: 403, error: "not_installed", message: found.message } : found;
  }
  if (String(claims.repository_id) !== String(found.id)) {
    throw new Refused(403, "wrong_repository", `The token's repository id is not ${subject.repo}'s.`);
  }
  const wanted = `${subject.repo}/${PREVIEW_WORKFLOW}@refs/heads/${found.branch}`;
  if (claims.job_workflow_ref !== wanted) {
    throw new Refused(403, "wrong_workflow", `Only ${PREVIEW_WORKFLOW} on ${found.branch} gets the Fly token, not ${String(claims.job_workflow_ref)}.`);
  }
  return { status: 200, token: env.FLY_PREVIEW_TOKEN };
}

/** POST /v1/fly/preview-token: `{token}` with `cache-control: no-store`, or `{error, message}`. Records one `gateway.call`
 * row (operation `fly-preview-token`, machine `github-actions`, subject the repository) and never the token. */
export async function flyPreviewTokenRoute(request: Request, env: Env, ctx: ExecutionContext, audience: string): Promise<Response> {
  const started = Date.now();
  const subject = { repo: "" };
  let answer: Answer;
  try {
    answer = await decide(request, env, audience, started, subject);
  } catch (error) {
    if (!(error instanceof Refused)) throw error;
    answer = { status: error.status, error: error.error, message: error.message };
  }
  recordCall(env, ctx, {
    machine: "github-actions",
    session: null,
    agent: null,
    operation: "fly-preview-token",
    provider: "fly",
    ...(subject.repo ? { subject: subject.repo } : {}),
    via: "free",
    estimateUsd: 0,
    chargedUsd: null,
    ok: answer.status === 200,
    status: answer.status,
    started,
  });
  const headers = { "cache-control": "no-store" };
  return answer.token ? json({ token: answer.token }, 200, headers) : json({ error: answer.error, message: answer.message }, answer.status, headers);
}
