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
  throw new Error("not implemented");
}
