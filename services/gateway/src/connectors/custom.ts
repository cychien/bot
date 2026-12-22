import type { Definition, Route } from "./recipes";

export function requestFor(d: Definition, route: Route, input: Record<string, unknown>): { url: string; method: string; body?: string } | null {
  const url = new URL("https://" + d.host + route.path);
  if (Object.keys(input).length !== Object.keys(route.inputs).length) return null;
  for (const [key, type] of Object.entries(route.inputs)) {
    const value = input[key];
    if (!Object.hasOwn(input, key) || typeof value !== type || (typeof value === "number" && !Number.isFinite(value)) || (typeof value === "string" && value.length > 1024)) return null;
    if (route.method === "GET") url.searchParams.set(key, String(value));
  }
  if (route.method === "GET") return url.href.length <= 4096 ? { url: url.href, method: route.method } : null;
  const body = JSON.stringify(input);
  return body.length <= 8192 ? { url: url.href, method: route.method, body } : null;
}

export async function boundedJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Missing response");
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
  let size = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 262144) throw new Error("Response too large");
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } finally {
    await reader.cancel();
  }
}

export function secretForms(secrets: string[]) {
  return secrets.flatMap(secret => {
    const encoded = btoa(secret);
    return [secret, encodeURIComponent(secret), encoded, encoded.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")];
  });
}

export async function customResult(response: Response, route: Route, secrets: string[]): Promise<string | null> {
  let data = await boundedJson(response);
  for (const part of route.rows?.split(".") ?? []) {
    if (!data || typeof data !== "object" || !Object.hasOwn(data, part)) return null;
    data = (data as Record<string, unknown>)[part];
  }
  const rows = Array.isArray(data) ? data : [data];
  const values = [];
  const sensitive = secretForms(secrets);
  for (const row of rows.slice(0, 100)) {
    if (!row || typeof row !== "object" || Array.isArray(row)) return null;
    const picked: Record<string, unknown> = {};
    for (const field of route.fields) {
      if (!Object.hasOwn(row, field)) continue;
      const value = row[field];
      if (typeof value === "string" && sensitive.some((part) => value.includes(part))) return null;
      if (value === null || typeof value === "string" || typeof value === "boolean" || Number.isFinite(value)) picked[field] = value;
    }
    if (!Object.keys(picked).length) return null;
    values.push(picked);
  }
  const text = JSON.stringify({ values, more: rows.length > 100 });
  return text.length <= 64000 ? text : null;
}
