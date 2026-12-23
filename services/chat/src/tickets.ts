// The sockets that a ticket opens, to a box under /v1/box and to a device of its owner under /v1/client.
import { companion } from "./companion";
import type { Env } from "./env";
import { screen } from "./screen";
import { terminal } from "./terminal";

const KINDS = { terminal: ["tt_", terminal], screen: ["ts_", screen], companion: ["tc_", companion] } as const;

export function ticketed(env: Env, path: string): { fetch(request: Request): Promise<Response> } | null {
  const [, kind, ticket] = /^\/v1\/(?:box|client)\/(terminal|screen|companion)\/(t[a-z]_[A-Za-z0-9_-]{22})$/.exec(path) ?? [];
  if (!kind || !ticket) return null;
  const [prefix, object] = KINDS[kind as keyof typeof KINDS];
  return ticket.startsWith(prefix) ? object(env, ticket) : null;
}
