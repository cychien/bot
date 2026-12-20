import { boundedJson } from "./custom";

const methods = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);
const credentials = /^(?:authorization|cookie|setcookie|password|passwd|secret|clientsecret|token|accesstoken|refreshtoken|idtoken|authtoken|apikey|privatekey|signingsecret|webhooksecret|sessiontoken|credentials)$/i;

function credentialField(name: string): boolean {
  return credentials.test(name.replace(/[-_]/g, ""));
}

export function apiRequest(host: string, input: Record<string, unknown>) {
  if (Object.keys(input).some((key) => !["method", "path", "query", "body"].includes(key))) return null;
  const { method, path, query, body } = input;
  if (typeof method !== "string" || !methods.has(method)) return null;
  if (typeof path !== "string" || path.length > 4096 || !path.startsWith("/") || path.startsWith("//") || /[\\?#\s\u0000-\u001f\u007f]/.test(path)) return null;
  const url = new URL("https://" + host + path);
  if (url.hostname !== host || url.pathname !== path) return null;
  if (query !== undefined) {
    if (!query || typeof query !== "object" || Array.isArray(query)) return null;
    for (const [key, value] of Object.entries(query)) {
      if (!key || credentialField(key)) return null;
      for (const item of Array.isArray(value) ? value : [value]) {
        if (typeof item !== "string" && typeof item !== "boolean" && !Number.isFinite(item)) return null;
        url.searchParams.append(key, String(item));
      }
    }
  }
  if (url.href.length > 4096) return null;
  if (body === undefined) return { url: url.href, method };
  if (method === "GET" || !body || typeof body !== "object") return null;
  const json = JSON.stringify(body);
  if (new TextEncoder().encode(json).length > 65536) return null;
  return { url: url.href, method, body: json };
}

export async function apiResult(response: Response, secret: string): Promise<string | null> {
  if (response.status === 204 || response.status === 205) return JSON.stringify({ status: response.status });
  const data = await boundedJson(response);
  const encoded = btoa(secret);
  const sensitive = [secret, encodeURIComponent(secret), encoded, encoded.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")];
  const exposes = (text: string) => sensitive.some((value) => text.includes(value));
  const text = JSON.stringify({ status: response.status, data }, (key, value) => {
    if (credentialField(key)) return undefined;
    if (exposes(key) || (typeof value === "string" && exposes(value))) throw new Error("Unsafe API response");
    return value;
  });
  return text.length <= 64000 && !exposes(text) ? text : null;
}
