// The gateway as the dev stack runs it: the real Worker, with /admin signed in as the stack's first ADMIN_EMAILS
// address (Cloudflare Access guards /admin in production, and Access cannot sit in front of 127.0.0.1), and
// /__dev/signin, which signs this machine's browser in as the owner: Google refuses to sign in inside the frame a
// review tool previews the client in.
import gateway, { GatewayRpc, Ledger, MachinePool } from "../../services/gateway/src/index";
import { simulateMessage, simulatedSlack, Vault } from "./slack";
import type { Env } from "../../services/gateway/src/env";
import { FOUNDER } from "../../services/gateway/src/identity";
import { ledger } from "../../services/gateway/src/ledger";
import { githubDelivered } from "../../services/gateway/src/hooks";
import { sha256 } from "../../services/gateway/src/util";
import { verify } from "../../services/relay/src/webhook";

export { GatewayRpc, Ledger, MachinePool, Vault };

const TEAM = "dev.cloudflareaccess.com";
const AUD = "dev-aud";
let keys: CryptoKeyPair | null = null;

const b64u = (bytes: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const encoded = (value: unknown) => b64u(new TextEncoder().encode(JSON.stringify(value)));

async function accessJwt(email: string): Promise<string> {
  keys ??= (await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const signed = `${encoded({ alg: "RS256", kid: "dev" })}.${encoded({ aud: AUD, iss: `https://${TEAM}`, exp: Math.floor(Date.now() / 1000) + 600, email })}`;
  return `${signed}.${b64u(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", keys.privateKey, new TextEncoder().encode(signed)))}`;
}

const realFetch = globalThis.fetch;
globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = input instanceof Request ? input.url : String(input);
  if (url === `https://${TEAM}/cdn-cgi/access/certs` && keys) return Response.json({ keys: [{ ...(await crypto.subtle.exportKey("jwk", keys.publicKey)), kid: "dev" }] });
  return simulatedSlack(url, init) ?? realFetch(input, init);
};

const SESSION_S = 30 * 86400;

/** Only from this machine, through the client's dev server; never through the tunnel. */
async function ownerSignIn(request: Request, env: Env): Promise<Response> {
  if (new URL(request.url).hostname !== "127.0.0.1" || request.headers.has("cf-ray")) return new Response("Not found", { status: 404 });
  const session = await ledger(env, FOUNDER).createClientSession("Dev sign-in", `cs2.${FOUNDER}.`);
  const headers = new Headers({ location: "/", "cache-control": "no-store" });
  headers.append("set-cookie", `__Host-session=${session}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${SESSION_S}`);
  return new Response(null, { status: 302, headers });
}

export default {
  async fetch(request: Request, env: Env & { GITHUB_WEBHOOK_SECRET?: string }, ctx: ExecutionContext): Promise<Response> {
    Object.assign(env, { ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD });
    if (new URL(request.url).pathname === "/github/webhook" && request.method === "POST" && env.GITHUB_WEBHOOK_SECRET) {
      const raw = await request.arrayBuffer();
      if (!await verify(env.GITHUB_WEBHOOK_SECRET, raw, request.headers.get("x-hub-signature-256"))) {
        return Response.json({ error: "bad_signature" }, { status: 401 });
      }
      const event = request.headers.get("x-github-event") ?? "";
      const text = new TextDecoder().decode(raw);
      await githubDelivered(env, event, await sha256(text), text, Date.now());
      return Response.json({ accepted: true }, { status: 202 });
    }
    if (new URL(request.url).pathname === "/__dev/signin") return ownerSignIn(request, env);
    if (new URL(request.url).pathname === "/__dev/slack") return simulateMessage(request, env);
    if (new URL(request.url).pathname.startsWith("/admin")) {
      const headers = new Headers(request.headers);
      headers.set("cf-access-jwt-assertion", await accessJwt((env.ADMIN_EMAILS ?? "").split(",")[0]!.trim()));
      request = new Request(request, { headers });
    }
    return gateway.fetch(request, env, ctx);
  },
};
