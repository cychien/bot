// Notices for Bucky's own apps on Apple devices: one request per device to Apple's push service, signed with the key of
// the team that the apps are from.
import { b64url } from "./webpush";

/** An app on a device, as it registered: where its notices go, and its bundle ID. */
export interface AppleDevice {
  endpoint: string;
  topic: string;
}

/** The team's key: the text of its .p8 file, the key's own ID, and the team's. */
export interface AppleKey {
  pem: string;
  id: string;
  team: string;
}

export interface AppleRefusal {
  status: number;
  reason: string;
  /** The app is no longer on that device. */
  gone: boolean;
}

const GONE = ["BadDeviceToken", "DeviceTokenNotForTopic", "ExpiredToken", "Unregistered"];
/** Apple refuses a token older than an hour, and a sender that makes a new one more often than every 20 minutes. */
const TOKEN_MS = 40 * 60_000;
const COLLAPSE_BYTES = 64;

const enc = new TextEncoder();
let signed: { key: string; token: string; at: number } | null = null;

export async function providerToken(key: AppleKey, now = Date.now()): Promise<string> {
  if (signed?.key === key.id && now - signed.at < TOKEN_MS && now >= signed.at) return signed.token;
  const der = Uint8Array.from(atob(key.pem.replace(/-----[^-]+-----|\s|\\n/g, "")), (c) => c.charCodeAt(0));
  const secret = await crypto.subtle.importKey("pkcs8", der, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const said = [{ alg: "ES256", kid: key.id }, { iss: key.team, iat: Math.floor(now / 1000) }].map((part) => b64url(enc.encode(JSON.stringify(part)))).join(".");
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, secret, enc.encode(said));
  signed = { key: key.id, token: `${said}.${b64url(new Uint8Array(signature))}`, at: now };
  return signed.token;
}

/** Null once Apple took it. `together`: a later one with the same words here takes this one's place. */
export async function sendApple(device: AppleDevice, payload: object, key: AppleKey, together?: string, ttlSeconds = 86_400): Promise<AppleRefusal | null> {
  const collapse = together && b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(together)))).slice(0, COLLAPSE_BYTES);
  const response = await fetch(device.endpoint, {
    method: "POST",
    headers: {
      authorization: `bearer ${await providerToken(key)}`,
      "content-type": "application/json",
      "apns-topic": device.topic,
      "apns-push-type": "alert",
      "apns-priority": "10",
      "apns-expiration": String(Math.floor(Date.now() / 1000) + ttlSeconds),
      ...(collapse && { "apns-collapse-id": collapse }),
    },
    body: JSON.stringify(payload),
  });
  if (response.ok) return null;
  const { reason = "" } = await response.json<{ reason?: string }>().catch(() => ({ reason: "" }));
  return { status: response.status, reason, gone: response.status === 410 || GONE.includes(reason) };
}

/** What an app says of itself. `sandbox`: it was built for its developer, whose pushes go another way. */
export function appleDevice(value: unknown): AppleDevice | null {
  const { token, topic, sandbox } = (value ?? {}) as { token?: unknown; topic?: unknown; sandbox?: unknown };
  if (typeof token !== "string" || !/^[0-9a-f]{64,200}$/.test(token) || typeof topic !== "string" || !/^[A-Za-z0-9.-]{1,155}$/.test(topic)) return null;
  return { endpoint: `https://api.${sandbox === true ? "sandbox." : ""}push.apple.com/3/device/${token}`, topic };
}
