import type { MenuEntry } from "./contract";

/** `keyword-ideas` -> `keywordIdeas`. */
export function methodName(operation: string): string {
  return operation.replace(/-([a-z0-9])/g, (_, c: string) => c.toUpperCase());
}

const RESERVED = new Set(["codemode", "approvals", "results"]);

/** A provider name usable as a sandbox binding, or null (then the provider is left out, and logged). */
export function providerGlobal(provider: string): string | null {
  return /^[a-z][a-z0-9]*$/.test(provider) && !RESERVED.has(provider) ? provider : null;
}

/** The JSON Schema of an operation's task: every param a property described by its check's sentence, the required ones
 * listed, nothing else allowed. Loose on types on purpose: the gateway validates, and its problems come back as text.
 * Built as mutable arrays: Code Mode's `JSONSchema7` does not take readonly ones. */
export function inputSchema(entry: MenuEntry) {
  return {
    type: "object" as const,
    properties: Object.fromEntries(entry.params.map((p) => [p.name, { description: p.description }])),
    required: entry.params.filter((p) => p.required).map((p) => p.name),
    additionalProperties: false,
  };
}
