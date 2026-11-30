import type { Env } from "./env";

const CERTS_TTL_MS = 3600_000;
let certs: { team: string; at: number; keys: JsonWebKey[] } | null = null;

export class AccessError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

function base64url(text: string): Uint8Array {
  const padded = text.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((text.length + 3) % 4);
  return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
}

async function keys(team: string, refresh: boolean): Promise<JsonWebKey[]> {
  if (!refresh && certs && certs.team === team && Date.now() - certs.at < CERTS_TTL_MS) return certs.keys;
  const response = await fetch(`https://${team}/cdn-cgi/access/certs`);
  if (!response.ok) throw new AccessError(`Cloudflare Access certificates answered ${response.status}`, 502);
  const body = (await response.json()) as { keys?: JsonWebKey[] };
  certs = { team, at: Date.now(), keys: body.keys ?? [] };
  return certs.keys;
}

export async function adminEmail(request: Request, env: Env): Promise<string> {
  const team = env.ACCESS_TEAM_DOMAIN;
  const audience = env.ACCESS_AUD;
  const admins = (env.ADMIN_EMAILS ?? "").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean);
  if (!team || !audience || !admins.length) {
    throw new AccessError("Cloudflare Access is not configured: set ACCESS_TEAM_DOMAIN, ACCESS_AUD, and ADMIN_EMAILS (see gateway/README.md).", 503);
  }
  const token = request.headers.get("cf-access-jwt-assertion");
  if (!token) throw new AccessError("This page needs Cloudflare Access; open it in the browser you signed in with.", 401);
  const [head, body, signature] = token.split(".");
  if (!head || !body || !signature) throw new AccessError("malformed Access token", 401);
  const header = JSON.parse(new TextDecoder().decode(base64url(head))) as { kid?: string; alg?: string };
  if (header.alg !== "RS256") throw new AccessError("unexpected Access token algorithm", 401);
  let jwk = (await keys(team, false)).find((k) => (k as { kid?: string }).kid === header.kid);
  if (!jwk) jwk = (await keys(team, true)).find((k) => (k as { kid?: string }).kid === header.kid);
  if (!jwk) throw new AccessError("the Access token was signed with an unknown key", 401);
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const valid = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, base64url(signature), new TextEncoder().encode(`${head}.${body}`));
  if (!valid) throw new AccessError("the Access token's signature is invalid", 401);
  const claims = JSON.parse(new TextDecoder().decode(base64url(body))) as { aud?: string | string[]; iss?: string; exp?: number; email?: string };
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!audiences.includes(audience)) throw new AccessError("the Access token is for another application", 401);
  if (claims.iss !== `https://${team}`) throw new AccessError("the Access token comes from another team", 401);
  if (!claims.exp || claims.exp * 1000 < Date.now()) throw new AccessError("the Access token expired; reload the page", 401);
  const email = (claims.email ?? "").toLowerCase();
  if (!admins.includes(email)) throw new AccessError(`${email || "this identity"} may not approve spending`, 403);
  return email;
}

export function sameOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  return origin !== null && origin === new URL(request.url).origin;
}
