export type Binding = { key: string; header: string };
export type ApiAccess = {
  host: string;
  auth: "bearer" | "x-api-key" | "basic" | "headers";
  fields?: Binding[];
  extra?: (Binding & { reason: string })[];
};
/** What programs on the bot's own computer read as environment variables, for a service that no request from here can
 * reach: one that wants signed requests, its own command line, a database. */
export type ProgramKeys = { vars: string[] };
export type Credential = string | Record<string, string>;
export const HEADER_VALUE_LIMIT = 4096;
/** Room for a private key or a service account, which have many lines. */
export const VARIABLE_LIMIT = 16_384;

export function bindings(access: ApiAccess): Binding[] {
  switch (access.auth) {
    case "bearer": return [{ key: "token", header: "Authorization" }];
    case "x-api-key": return [{ key: "api-key", header: "X-API-Key" }];
    case "basic": return [{ key: "basic", header: "Basic" }];
    case "headers": return access.fields!;
  }
}

export const allBindings = (access: ApiAccess) => [...bindings(access), ...access.extra ?? []];

export function credentialFields(access: ApiAccess | ProgramKeys): Binding[] {
  if ("vars" in access) return access.vars.map((key) => ({ key, header: "" }));
  return allBindings(access).flatMap(({ key, header }) => header === "Basic"
    ? [{ key: key + ".username", header: "Basic username" }, { key: key + ".password", header: "Basic password" }]
    : [{ key, header }]);
}

export function validHeader(name: string) {
  return /^(?!x-dev-|x-forwarded-|proxy-|cf-|sec-)(?:apikey|(?:[a-z0-9]{1,24}[-_]){1,5}(?:key|token|secret|id))$/i.test(name);
}

function validBinding(field: Binding) {
  return field && typeof field.key === "string" && /^[a-z][a-z0-9-]{0,39}$/.test(field.key) && !Object.hasOwn(Object.prototype, field.key) &&
    typeof field.header === "string" && (validHeader(field.header) || field.header === "Authorization" || field.header === "Basic");
}

function distinctHeaders(fields: Binding[]) {
  return new Set(fields.map(f => f.header === "Basic" ? "authorization" : f.header.toLowerCase())).size === fields.length;
}

export function validAccess(d: ApiAccess) {
  if (d.auth === "headers") {
    if (!Array.isArray(d.fields) || !d.fields.length || !d.fields.every(f => validBinding(f) && Object.keys(f).length === 2) || !distinctHeaders(d.fields)) return false;
  } else if (!["bearer", "x-api-key", "basic"].includes(d.auth) || d.fields !== undefined) return false;
  if (d.extra !== undefined && (!Array.isArray(d.extra) || !d.extra.every(f => validBinding(f) && Object.keys(f).length === 3 &&
    typeof f.reason === "string" && !!f.reason.trim() && f.reason.length <= 300))) return false;
  const all = allBindings(d);
  return all.length <= 16 && new Set(all.map(f => f.key)).size === all.length;
}

export function validVars({ vars }: ProgramKeys) {
  return Array.isArray(vars) && vars.length > 0 && vars.length <= 8 && new Set(vars).size === vars.length &&
    vars.every((name) => typeof name === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(name));
}

function fits(access: ApiAccess | ProgramKeys, { header }: Binding, part: string): boolean {
  if ("vars" in access) return part.trim() !== "" && part.length <= VARIABLE_LIMIT && !part.includes("\0");
  return /^[!-~]+$/.test(part) && part.length <= HEADER_VALUE_LIMIT && (header === "Basic username" ? !part.includes(":") : part.length >= 8);
}

export function suppliedSecrets(access: ApiAccess | ProgramKeys, value: unknown): Record<string, string> | null {
  const fields = credentialFields(access);
  if (typeof value === "string" && fields.length === 1) value = { [fields[0]!.key]: value };
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  for (const [key, part] of Object.entries(value)) {
    const field = fields.find(f => f.key === key);
    if (!field || typeof part !== "string" || !fits(access, field, part)) return null;
  }
  return value as Record<string, string>;
}

/** The credentials in a file that the bot wrote: the bare one, or JSON that names each. */
export function secretsIn(access: ApiAccess | ProgramKeys, file: string): Record<string, string> | null {
  const fields = credentialFields(access);
  const complete = (value: unknown) => {
    const values = suppliedSecrets(access, value);
    return values && fields.every((f) => Object.hasOwn(values, f.key)) ? values : null;
  };
  try {
    const named = complete(JSON.parse(file));
    if (named) return named;
  } catch {
    // It is the credential itself.
  }
  return fields.length === 1 ? complete({ [fields[0]!.key]: file.trim() }) : null;
}

export function decodeSecrets(access: ApiAccess | ProgramKeys, text: string) {
  const fields = credentialFields(access);
  const values = suppliedSecrets(access, fields.length === 1 ? text : JSON.parse(text));
  if (!values || fields.some(f => !Object.hasOwn(values, f.key))) throw new Error("Missing credentials");
  return values;
}

export function selectBindings(access: ApiAccess, keys: unknown) {
  if (keys === undefined) return bindings(access);
  const fields = allBindings(access);
  if (!Array.isArray(keys) || !keys.length || keys.length > fields.length || new Set(keys).size !== keys.length) return null;
  const selected = fields.filter(f => keys.includes(f.key));
  return selected.length === keys.length && distinctHeaders(selected) ? selected : null;
}

export function authorize(access: ApiAccess, selected: Binding[], text: string) {
  const values = decodeSecrets(access, text);
  const headers = new Headers({ accept: "application/json" });
  const sensitive = Object.values(values);
  for (const { key, header } of selected) {
    if (header === "Basic") {
      const pair = values[key + ".username"] + ":" + values[key + ".password"];
      headers.set("authorization", "Basic " + btoa(pair));
      sensitive.push(pair);
    } else {
      headers.set(header, header === "Authorization" ? "Bearer " + values[key] : values[key]!);
    }
  }
  return { headers, sensitive };
}
