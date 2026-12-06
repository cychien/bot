// MCP over Streamable HTTP, the stateless subset: every POST is one JSON-RPC message answered with one JSON body, no
// session id, no server-initiated stream. That is all Claude Code needs from a tool server, and it keeps the protocol a
// pure function: `answer(message, surface)`. The surface is the domain; nothing past this file sees JSON-RPC.

export const PROTOCOL_VERSION = "2025-06-18";

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  /** Absent for a notification, which gets no answer. */
  id?: string | number | null;
  method: string;
  params?: unknown;
}

export type JsonRpcReply =
  | { jsonrpc: "2.0"; id: string | number | null; result: unknown }
  | { jsonrpc: "2.0"; id: string | number | null; error: { code: number; message: string; data?: unknown } };

export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: { readonly [key: string]: unknown };
}

/** What a tool call came to, as the model reads it: text for the transcript, the same value structured for clients
 * that read `structuredContent`, and whether it is an error the model should see as one. */
export interface ToolAnswer {
  text: string;
  structured: unknown;
  isError: boolean;
}

export interface ToolSurface {
  name: string;
  version: string;
  /** Sent in `initialize`; Claude Code shows server instructions to the model. */
  instructions: string;
  tools: readonly ToolSpec[];
  call(name: string, args: unknown): Promise<ToolAnswer>;
}

/** Protocol revisions whose tool subset this server speaks unchanged; any other request gets PROTOCOL_VERSION. */
export const SUPPORTED_VERSIONS: readonly string[] = ["2025-11-25", PROTOCOL_VERSION, "2025-03-26"];

export const PARSE_ERROR = -32700;
export const INVALID_REQUEST = -32600;
export const METHOD_NOT_FOUND = -32601;
export const INVALID_PARAMS = -32602;
export const FORBIDDEN = -32003;

export function failure(id: string | number | null, code: number, message: string): JsonRpcReply {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function isRequest(message: unknown): message is JsonRpcRequest {
  if (typeof message !== "object" || message === null || Array.isArray(message)) return false;
  const m = message as Record<string, unknown>;
  const id = m.id;
  return m.jsonrpc === "2.0" && typeof m.method === "string" && (id === undefined || id === null || typeof id === "string" || typeof id === "number");
}

/** The id to answer an invalid message with: its own when it has a usable one, else null. */
export function idOf(message: unknown): string | number | null {
  if (typeof message !== "object" || message === null) return null;
  const id = (message as { id?: unknown }).id;
  return typeof id === "string" || typeof id === "number" ? id : null;
}

function params(request: JsonRpcRequest): Record<string, unknown> {
  const p = request.params;
  return typeof p === "object" && p !== null && !Array.isArray(p) ? (p as Record<string, unknown>) : {};
}

/** One message in, at most one reply out (null for notifications):
 *   initialize                -> { protocolVersion, capabilities: { tools: {} }, serverInfo, instructions }
 *   notifications/initialized -> null
 *   ping                      -> {}
 *   tools/list                -> { tools }
 *   tools/call                -> { content: [{ type: "text", text }], structuredContent, isError }
 *   anything else             -> error -32601; a message that is not JSON-RPC -> error -32600
 * A tool that throws is answered as `isError: true` with the message, never as a protocol error: the model should read
 * it and adapt, as with any failed tool. */
export async function answer(message: unknown, surface: ToolSurface): Promise<JsonRpcReply | null> {
  if (!isRequest(message)) return failure(idOf(message), INVALID_REQUEST, "Not a JSON-RPC 2.0 request.");
  if (message.id === undefined) return null;
  const id = message.id;
  const ok = (result: unknown): JsonRpcReply => ({ jsonrpc: "2.0", id, result });
  switch (message.method) {
    case "initialize": {
      const asked = params(message).protocolVersion;
      const protocolVersion = typeof asked === "string" && SUPPORTED_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSION;
      return ok({
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: surface.name, version: surface.version },
        instructions: surface.instructions,
      });
    }
    case "ping":
      return ok({});
    case "tools/list":
      return ok({ tools: surface.tools });
    case "tools/call": {
      const { name, arguments: args } = params(message);
      if (typeof name !== "string" || !surface.tools.some((tool) => tool.name === name)) {
        return failure(id, INVALID_PARAMS, `Unknown tool: ${String(name)}.`);
      }
      let reply: ToolAnswer;
      try {
        reply = await surface.call(name, args ?? {});
      } catch (err) {
        const text = err instanceof Error ? err.message : String(err);
        reply = { text, structured: { error: text }, isError: true };
      }
      return ok({ content: [{ type: "text", text: reply.text }], structuredContent: reply.structured, isError: reply.isError });
    }
    default:
      return failure(id, METHOD_NOT_FOUND, `Method not found: ${message.method}.`);
  }
}
