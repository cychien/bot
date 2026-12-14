import { startAuthentication, startRegistration } from "@simplewebauthn/browser";

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await response.json().catch(() => ({}))) as { error?: string };
  if (!response.ok) throw new ApiError(data.error ?? `HTTP ${response.status}`, response.status);
  return data as T;
}

export function deviceName(): string {
  const ua = navigator.userAgent;
  const kind = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Android/.test(ua) ? "Android" : /Mac/.test(ua) ? "Mac" : /Windows/.test(ua) ? "Windows" : "Device";
  const browser = /Edg\//.test(ua) ? "Edge" : /Chrome\//.test(ua) ? "Chrome" : /Firefox\//.test(ua) ? "Firefox" : /Safari\//.test(ua) ? "Safari" : "";
  return browser ? `${kind} ${browser}` : kind;
}

type Ceremony = { challengeId: string; options: never };

export async function signIn(): Promise<void> {
  const { challengeId, options } = await call<Ceremony>("POST", "/v1/client/session/options");
  const response = await startAuthentication({ optionsJSON: options });
  await call("POST", "/v1/client/session", { challengeId, response, device: deviceName() });
}

export async function enroll(code: string): Promise<void> {
  const { challengeId, options } = await call<Ceremony>("POST", "/v1/client/enroll/options", { code });
  const response = await startRegistration({ optionsJSON: options });
  await call("POST", "/v1/client/enroll", { challengeId, response, device: deviceName() });
}

/** The owner's decision on a card, made with their passkey: the server binds it into the challenge, so the tap approves
 * exactly this decision. */
export async function decideCard(id: string, decision: string): Promise<void> {
  const path = `/v1/client/cards/${encodeURIComponent(id)}`;
  const { challengeId, options } = await call<Ceremony>("POST", `${path}/options`, { decision });
  const response = await startAuthentication({ optionsJSON: options });
  await call("POST", `${path}/decide`, { challengeId, response });
}

export function signOut(): Promise<unknown> {
  return call("DELETE", "/v1/client/session");
}

export function me(): Promise<{ device: string }> {
  return call("GET", "/v1/client/me");
}

/** A passkey prompt the person cancelled reads better as that than as the browser's own error. */
export function explain(error: unknown): string {
  if (error instanceof Error && error.name === "NotAllowedError") return "The passkey prompt was closed. Try again when you're ready.";
  return error instanceof Error ? error.message : String(error);
}
