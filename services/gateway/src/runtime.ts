import { release, report, type Release } from "../../box/src/runtime/release";
import type { Env } from "./env";
import { machinePool } from "./machinepool";
import { machineCaller, presentedToken } from "./tokens";
import { json, unauthorized } from "./util";

export async function runtimeTarget(env: Env): Promise<Release | null> {
  const current = await env.RUNTIME.get("runtime/current.json");
  if (!current) return null;
  if (!env.RUNTIME_PUBLIC_KEY) throw new Error("Missing runtime verification key");
  const decode = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("spki", decode(env.RUNTIME_PUBLIC_KEY), "Ed25519", false, ["verify"]);
  const signed = await current.json<{ target: unknown; signature: string }>();
  const target = release(signed.target);
  const payload = new TextEncoder().encode(JSON.stringify(target));
  if (!(await crypto.subtle.verify("Ed25519", key, decode(signed.signature), payload))) throw new Error("Invalid runtime signature");
  return target;
}

export async function runtimeRoute(request: Request, env: Env, path: string): Promise<Response> {
  const caller = await machineCaller(env, presentedToken(request), Date.now());
  if (!caller) return unauthorized();
  const machine = request.headers.get("X-Machine") ?? "";
  if (!/^[a-z0-9-]{1,63}$/.test(machine)) return unauthorized();
  const pool = machinePool(env);
  if (path === "/v1/machine/runtime" && request.method === "POST") {
    const state = report(await request.json().catch(() => null));
    if (!state) return json({ error: "invalid_runtime_report" }, 400);
    return await pool.runtimeReport(caller.who, machine, state) ? new Response(null, { status: 204 }) : unauthorized();
  }
  if (request.method !== "GET" || !(await pool.ownedMachine(caller.who, machine, true))) return unauthorized();
  const headers = { "cache-control": "no-store" };
  let target: Release | null;
  try {
    target = await runtimeTarget(env);
  } catch {
    return json({ error: "runtime_unavailable" }, 503, headers);
  }
  if (path === "/v1/machine/runtime") return json(target, 200, headers);
  if (target && path === "/v1/machine/runtime/" + target.box.digest) {
    const data = await env.RUNTIME.get("runtime/box/" + target.box.digest);
    if (data) return new Response(data.body, { headers: { ...headers, "content-type": "application/octet-stream" } });
  }
  return new Response(null, { status: 404 });
}
