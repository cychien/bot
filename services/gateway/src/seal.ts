// AES-256-GCM under the gateway's KEK. The associated data names where a sealed value lives (`<account>:<table>:<id>`),
// so a value copied to another account or row does not open.
import type { Env } from "./env";
import { base64url } from "./util";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const IV_BYTES = 12;

export class SealError extends Error {}

function fromBase64url(value: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]*$/.test(value)) throw new SealError("Not base64url");
  return Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
}

let held: { config: string; key: Promise<CryptoKey> } | undefined;

export function kek(env: Env): Promise<CryptoKey> {
  const config = env.KEK ?? "";
  if (held?.config !== config) {
    const raw = fromBase64url(config);
    if (raw.length !== 32) throw new SealError("KEK must be 32 bytes, base64url");
    held = { config, key: crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]) };
  }
  return held.key;
}

export async function seal(key: CryptoKey, where: string, plaintext: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: encoder.encode(where) }, key, encoder.encode(plaintext));
  return `${base64url(iv)}.${base64url(new Uint8Array(sealed))}`;
}

export async function unseal(key: CryptoKey, where: string, value: string): Promise<string> {
  const [iv, body, ...extra] = value.split(".");
  if (!iv || !body || extra.length) throw new SealError("Not a sealed value");
  try {
    const opened = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromBase64url(iv), additionalData: encoder.encode(where) }, key, fromBase64url(body));
    return decoder.decode(opened);
  } catch {
    throw new SealError("The sealed value does not open here");
  }
}
