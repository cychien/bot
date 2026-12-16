// The bot's own way to reach the owner: an MCP server named `chat` on localhost, offered to every Claude Code session
// the box starts. `ask_user` puts a question card in the owner's chat and `notify_user` a note, each with a push; both
// are durable frames to the Desk, tied to the session's running turn. Claude Code in print mode has no AskUserQuestion,
// so this is how a bot asks.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { type IncomingMessage, type Server, createServer } from "node:http";
import { type BuckyAnswer, type BuckyCall, OPTIONS_LIMIT, type TurnId } from "../../chat/src/wire.ts";
import { BUCKY_TOOLS, unreachable } from "./bucky.ts";
import type { Emit } from "./claude.ts";

/** Where a session reaches the server, and the secret it shows, which Claude Code reads from BOX_CHAT_SECRET. */
export interface OwnerChannel {
  url: string;
  secret: string;
}

export const SECRET_ENV = "BOX_CHAT_SECRET";

export const TOOLS = [
  {
    name: "ask_user",
    description:
      "Ask the owner a question in their chat app, and notify their phone. Use it instead of AskUserQuestion, which this chat does not have, whenever you need the owner's decision or information to go on. When the answer is a choice, give 2 to 8 short options; the owner can also type an answer of their own. After calling it, end your turn without more words about it: the owner's answer arrives as their next message.",
    inputSchema: {
      type: "object",
      properties: {
        question: { type: "string", description: "The question, complete enough to answer from a phone." },
        options: { type: "array", items: { type: "string" }, maxItems: OPTIONS_LIMIT, description: "Short answers to tap." },
        multiSelect: { type: "boolean", description: "Whether the owner may pick several options." },
      },
      required: ["question"],
    },
  },
  {
    name: "notify_user",
    description:
      "Send the owner a push notification and a note in their chat app, and keep working. Use it when the owner must act on something while you go on: a pull request ready for their review, a login or a payment only they can do. Not for progress reports, and not for the reply at the end of your turn, which reaches them anyway.",
    inputSchema: {
      type: "object",
      properties: { message: { type: "string", description: "What the owner needs to do, in one or two sentences." } },
      required: ["message"],
    },
  },
] as const;

type Rpc = { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };
type OwnerFrame = Extract<Emit, { t: "ask" | "notify" }>;
type ToolCall = { id: string | number; name: string; args: Record<string, unknown> };

export function text(content: string, isError = false) {
  return { content: [{ type: "text", text: content }], ...(isError ? { isError: true } : {}) };
}

/** The JSON-RPC every one of the box's MCP servers speaks alike: the answer to send (null for a notification), or the
 * tool call for the server itself to answer. */
function rpc(message: Rpc, server: string, tools: readonly object[]): { done: object | null } | ToolCall {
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

/** One JSON-RPC message to `chat` from `session`'s harness. */
export function answer(message: Rpc, session: string, turnOf: (session: string) => TurnId | null, emit: (frame: OwnerFrame) => void): object | null {
  const r = rpc(message, "chat", TOOLS);
  return "done" in r ? r.done : { jsonrpc: "2.0", id: r.id, result: call(r.name, r.args, session, turnOf, emit) };
}

/** One JSON-RPC message to `bucky` from `session`'s harness: each tool call goes to the Desk, which answers it. */
export async function buckyAnswer(message: Rpc, session: string, turnOf: (session: string) => TurnId | null, send: (call: BuckyCall) => Promise<BuckyAnswer>): Promise<object | null> {
  const r = rpc(message, "bucky", BUCKY_TOOLS);
  if ("done" in r) return r.done;
  const tool = BUCKY_TOOLS.find((t) => t.name === r.name)?.name;
  const answer = tool ? await send({ id: String(r.id), turn: turnOf(session), tool, args: r.args }) : { ok: false, text: `No tool named ${r.name}.` };
  return { jsonrpc: "2.0", id: r.id, result: text(answer.text, !answer.ok) };
}

function call(name: string, args: Record<string, unknown>, session: string, turnOf: (session: string) => TurnId | null, emit: (frame: OwnerFrame) => void) {
  const turn = turnOf(session);
  if (turn === null) return text("No turn of this session is running, so the owner cannot be reached this way now.", true);
  if (name === "ask_user") {
    const question = typeof args.question === "string" ? args.question.trim() : "";
    if (!question) return text("ask_user needs a question.", true);
    const options = Array.isArray(args.options) ? args.options.filter((o): o is string => typeof o === "string" && o.trim() !== "").map((o) => o.trim()) : [];
    if (options.length > OPTIONS_LIMIT) return text(`ask_user takes at most ${OPTIONS_LIMIT} options.`, true);
    emit({ t: "ask", turn, question, options, multi: args.multiSelect === true && options.length > 1 });
    return text("The question is on the owner's screen, and their phone was notified. End your turn now; their answer arrives as their next message.");
  }
  if (name === "notify_user") {
    const message = typeof args.message === "string" ? args.message.trim() : "";
    if (!message) return text("notify_user needs a message.", true);
    emit({ t: "notify", turn, text: message });
    return text("The owner's phone was notified. Keep working.");
  }
  return text(`No tool named ${name}.`, true);
}

const BODY_LIMIT = 64 * 1024;

function body(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      data += chunk;
      if (data.length > BODY_LIMIT) reject(new Error("too large"));
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

/** The server of `chat` (`/mcp/<session>`) and `bucky` (`/bucky/<session>`), on 127.0.0.1 at a port the system picks,
 * behind a secret made when it starts. */
export class OwnerTools {
  private server: Server | null = null;
  private readonly secret = randomBytes(24).toString("hex");

  private readonly turnOf: (session: string) => TurnId | null;
  private readonly emit: (frame: OwnerFrame) => void;
  private readonly bucky: (call: BuckyCall) => Promise<BuckyAnswer>;

  constructor(turnOf: (session: string) => TurnId | null, emit: (frame: OwnerFrame) => void, bucky: (call: BuckyCall) => Promise<BuckyAnswer> = async () => unreachable("no Desk")) {
    this.turnOf = turnOf;
    this.emit = emit;
    this.bucky = bucky;
  }

  listen(): Promise<OwnerChannel> {
    const server = createServer(async (req, res) => {
      const [, server, session] = /^\/(mcp|bucky)\/([0-9a-f-]{36})$/.exec(req.url ?? "") ?? [];
      const shown = Buffer.from(/^Bearer (\S+)$/.exec(req.headers.authorization ?? "")?.[1] ?? "");
      const secret = Buffer.from(this.secret);
      if (!session || shown.length !== secret.length || !timingSafeEqual(shown, secret)) return res.writeHead(401).end();
      if (req.method !== "POST") return res.writeHead(405, { allow: "POST" }).end();
      let message: Rpc;
      try {
        message = JSON.parse(await body(req)) as Rpc;
      } catch {
        return res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Not JSON." } }));
      }
      const reply = server === "bucky" ? await buckyAnswer(message, session, this.turnOf, this.bucky) : answer(message, session, this.turnOf, this.emit);
      if (reply === null) return res.writeHead(202).end();
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(reply));
    });
    this.server = server;
    return new Promise((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        const port = typeof address === "object" && address ? address.port : 0;
        resolve({ url: `http://127.0.0.1:${port}`, secret: this.secret });
      });
    });
  }

  close(): void {
    this.server?.close();
  }
}
