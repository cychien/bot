// The fields in which the owner enters a key, and what the gateway is told once they did. Pure.
import { credentialFields, HEADER_VALUE_LIMIT, VARIABLE_LIMIT, type Binding } from "../../../gateway/src/connectors/credentials";
import { API_PROVIDERS } from "../../../gateway/src/connectors/recipes";
import type { ConnectionInfo } from "../../src/config";
import type { ConnectorChange } from "./api";

/** The credentials a connection waits for, or holds: those it asks to add, where it asks for more access. */
export function credentialInputs({ proposal, expansion }: Pick<ConnectionInfo, "proposal" | "expansion">) {
  const { provider, definition } = proposal!;
  if (!definition) return [{ key: "credential", label: API_PROVIDERS[provider].credential, min: 8, max: HEADER_VALUE_LIMIT }];
  if (provider === "env") return definition.vars.map((key) => ({ key, label: variableLabel(key), min: 1, max: VARIABLE_LIMIT }));
  const current = credentialFields(definition);
  const fields = expansion ? credentialFields(expansion.definition).filter((f) => !current.some((old) => old.key === f.key)) : current;
  return fields.map((f) => ({ key: f.key, label: fieldLabel(f), min: f.header === "Basic username" ? 1 : 8, max: HEADER_VALUE_LIMIT }));
}

/** What the gateway is told once the owner entered them. */
export function grant({ proposal, expansion }: Pick<ConnectionInfo, "proposal" | "expansion">, secrets: Record<string, string>): ConnectorChange {
  const { provider, operations, definition } = proposal!;
  if (expansion && provider === "api") return { op: "approve", definition, expansion, secret: secrets };
  return { op: "connect", provider, operations, definition, secret: provider === "api" || provider === "env" ? secrets : Object.values(secrets)[0]! };
}

const ACRONYMS = new Set(["API", "AWS", "CI", "DB", "DNS", "DSN", "GCP", "GH", "IAM", "ID", "JSON", "JWT", "NPM", "PAT", "PEM", "S3", "SMTP", "SQL", "SSH", "SSL", "TLS", "URI", "URL"]);

/** AWS_ACCESS_KEY_ID as its service writes it: AWS access key ID. */
function variableLabel(name: string) {
  const words = name.split("_").filter(Boolean).map((word) => (ACRONYMS.has(word) ? word : word.toLowerCase()));
  return words.join(" ").replace(/^./, (first) => first.toUpperCase());
}

function fieldLabel({ key, header }: Binding) {
  if (header === "Authorization" && key === "token") return "API key or token";
  return key.replace(/^basic\b/, "").replace(/[-.]/g, " ").trim().replace(/^./, s => s.toUpperCase()).replace(/\bapi\b/i, "API");
}
