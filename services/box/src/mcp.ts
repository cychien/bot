import type { BuckyAnswer, BuckyCall, TurnId } from "../../chat/src/wire.ts";
import { advertisedTools, toolDefinitions } from "./toolGuides.ts";

export type Rpc = { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };
type ToolCall = { id: string | number; name: string; args: Record<string, unknown> };

export function text(content: string, isError = false) {
  return { content: [{ type: "text", text: content }], ...(isError ? { isError: true } : {}) };
}

/** The JSON-RPC every one of the box's MCP servers speaks alike: the answer to send (null for a notification), or the
 * tool call for the server itself to answer. */
export function rpc(message: Rpc, server: string, tools: readonly object[]): { done: object | null } | ToolCall {
  const id = message.id ?? null;
  const reply = (result: object) => ({ done: { jsonrpc: "2.0", id, result } });
  if (typeof message.method !== "string") return { done: { jsonrpc: "2.0", id, error: { code: -32600, message: "Not a JSON-RPC request." } } };
  if (message.id === undefined) return { done: null };
  const params = (typeof message.params === "object" && message.params !== null ? message.params : {}) as Record<string, unknown>;
  switch (message.method) {
    case "initialize":
      return reply({
        protocolVersion: typeof params.protocolVersion === "string" ? params.protocolVersion : "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: server, version: "1" },
      });
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools });
    case "tools/call":
      return { id: message.id as string | number, name: String(params.name), args: (params.arguments ?? {}) as Record<string, unknown> };
    default:
      return { done: { jsonrpc: "2.0", id, error: { code: -32601, message: `No method ${message.method}.` } } };
  }
}

/** One JSON-RPC message to `bucky` from `session`'s harness: each tool call goes to the Desk, which answers it. */
export async function buckyAnswer(message: Rpc, session: string, turnOf: (session: string) => TurnId | null, send: (call: BuckyCall) => Promise<BuckyAnswer>): Promise<object | null> {
  const r = rpc(message, "bucky", advertisedTools);
  if ("done" in r) return r.done;
  const wrapped = r.name === "execute";
  const named = !wrapped ? r.name : Object.keys(r.args).every(k => k === "tool" || k === "args") ? r.args.tool : undefined;
  const tool = toolDefinitions.find(t => t.name === named)?.name;
  const args = wrapped ? r.args.args : r.args;
  const turn = turnOf(session);
  const answer = !tool ? { ok: false, text: wrapped ? "Give the name of a Bucky tool in tool and its arguments in args, and nothing else. Check search_context by tool name." : `No tool named ${r.name}.` }
    : wrapped && !turn ? { ok: false, text: "This turn is no longer active." }
    : !args || typeof args !== "object" || Array.isArray(args) ? { ok: false, text: "Supply the tool's arguments as an object in args." }
    : await send({ id: String(r.id), turn, tool, args });
  return { jsonrpc: "2.0", id: r.id, result: text(answer.text, !answer.ok) };
}
