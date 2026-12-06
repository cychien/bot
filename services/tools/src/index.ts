// tools: the owner's infrastructure as tools, for any Claude Code session on any of the owner's machines.
// A remote MCP server whose tools run Code Mode executions; every third-party call inside goes through the gateway.
//
//   POST /mcp    Authorization: Bearer <bot token>, X-Session: <Claude Code session id, optional>
//                ->  the ToolSession for (owner, machine, credential, session)  ->  one JSON-RPC answer
//
// Claude Code reaches this directly: a tool call is one round trip from its machine to Cloudflare plus the gateway's
// upstream call, and never passes through the chat.
//
// workerd takes every named export of this module for an entrypoint, so it exports only the default handler and the
// Durable Object classes; everything else lives in its own module.
import { caller, toolSession } from "./caller";
import type { Env } from "./env";
import { failure, PARSE_ERROR } from "./mcp";
import { ToolSession } from "./session";

export { CodemodeRuntime } from "@cloudflare/codemode";
export { ToolSession };

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path !== "/mcp") return Response.json({ error: "not_found" }, { status: 404 });
    // GET (a server-initiated stream) and DELETE (ending a transport session) mean nothing to a stateless server.
    if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
    const who = await caller(request, env, Date.now());
    if (who instanceof Response) return who;
    let message: unknown;
    try {
      message = await request.json();
    } catch {
      return Response.json(failure(null, PARSE_ERROR, "The body is not JSON."), { status: 400 });
    }
    const reply = await (await toolSession(env, who)).answerMcp(message, who);
    return reply ? Response.json(reply) : new Response(null, { status: 202 });
  },
} satisfies ExportedHandler<Env>;
