// The bot's own way to reach the owner: an MCP server named `chat` on localhost, offered to every Claude Code session
// the box starts. `ask_user` puts a question card in the owner's chat and `notify_user` a note, each with a push; both
// are durable frames to the Desk, tied to the session's running turn. Claude Code in print mode has no AskUserQuestion,
// so this is how a bot asks.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { type IncomingMessage, type Server, createServer } from "node:http";
import { type BuckyAnswer, type BuckyCall, CONTEXT_LIMIT, OPTIONS_LIMIT, QUESTION_LIMIT, type TurnId } from "../../chat/src/wire.ts";
import { unreachable } from "./bucky.ts";
import type { Emit } from "./claude.ts";
import { type Rpc, buckyAnswer, rpc, text } from "./mcp.ts";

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
      "Ask the owner a question in their chat app, and notify their phone. Use this card when a decision or missing information blocks the task. When the answer is a choice, give 2 to 8 short options; the owner can also type an answer of their own. The owner decides from this card, often on a phone, so put what you found and what each option means in `context`. Then end your turn: the owner's answer arrives as their next message.",
    inputSchema: {
      type: "object",
      properties: {
        question: { type: "string", description: "The question, complete enough to answer from a phone." },
        context: { type: "string", description: "Markdown shown above the question: the findings, risks and trade-offs the owner needs to answer well. Leave it out when the question says it all." },
        options: { type: "array", items: { type: "string" }, maxItems: OPTIONS_LIMIT, description: "Short answers to tap." },
        multiSelect: { type: "boolean", description: "Whether the owner may pick several options." },
      },
      required: ["question"],
    },
  },
  {
    name: "notify_user",
    description:
      "Send the owner an Inbox item, a chat note and a push notification, and keep working. Use it when the owner needs to act while you continue, such as reviewing a pull request, signing in or paying. Skip progress updates and duplicate requests already shown as questions or cards.",
    inputSchema: {
      type: "object",
      properties: { message: { type: "string", description: "What the owner needs to do, in one or two sentences." } },
      required: ["message"],
    },
  },
  {
    name: "attach_file",
    description: "Deliver a downloadable file in Bucky. Call this for each finished file the owner asks for. The chat displays a download when this call succeeds.",
    _meta: { "anthropic/alwaysLoad": true },
    inputSchema: {
      type: "object",
      properties: { path: { type: "string", description: "Path to one file in the bot's workspace, relative or absolute." } },
      required: ["path"],
    },
  },
] as const;

type OwnerFrame = Extract<Emit, { t: "ask" | "notify" }>;
type AttachFile = (turn: TurnId, path: string) => Promise<BuckyAnswer>;

/** One JSON-RPC message to `chat` from `session`'s harness. */
export function answer(message: Rpc, session: string, turnOf: (session: string) => TurnId | null, emit: (frame: OwnerFrame) => void, attach?: AttachFile): object | Promise<object> | null {
  const r = rpc(message, "chat", TOOLS);
  if ("done" in r) return r.done;
  const reply = (result: object) => ({ jsonrpc: "2.0", id: r.id, result });
  const turn = turnOf(session);
  if (turn === null) return reply(text("No turn of this session is running, so the owner cannot be reached this way now.", true));
  if (r.name === "attach_file") {
    const path = typeof r.args.path === "string" ? r.args.path : "";
    if (!path.trim()) return reply(text("attach_file needs the path to a finished file.", true));
    if (!attach) return reply(text("File delivery is unavailable on this machine.", true));
    return attach(turn, path).then(result => reply(text(result.text, !result.ok)));
  }
  return reply(call(r.name, r.args, turn, emit));
}

function call(name: string, args: Record<string, unknown>, turn: TurnId, emit: (frame: OwnerFrame) => void) {
  if (name === "ask_user") {
    const question = typeof args.question === "string" ? args.question.trim() : "";
    if (!question) return text("ask_user needs a question.", true);
    if (question.length > QUESTION_LIMIT) return text(`A question takes at most ${QUESTION_LIMIT} characters. Put the rest in context.`, true);
    const context = typeof args.context === "string" ? args.context.trim() : "";
    if (context.length > CONTEXT_LIMIT) return text(`context takes at most ${CONTEXT_LIMIT} characters. Keep what the owner needs to answer.`, true);
    const options = Array.isArray(args.options) ? args.options.filter((o): o is string => typeof o === "string" && o.trim() !== "").map((o) => o.trim()) : [];
    if (options.length > OPTIONS_LIMIT) return text(`ask_user takes at most ${OPTIONS_LIMIT} options.`, true);
    emit({ t: "ask", turn, question, ...(context ? { context } : {}), options, multi: args.multiSelect === true && options.length > 1 });
    return text("The question is on the owner's screen, and their phone was notified. Their answer arrives as their next message, so end your turn now. Close with what they should know that the card does not say, if anything; do not repeat the card.");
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
  private readonly attach?: AttachFile;

  constructor(turnOf: (session: string) => TurnId | null, emit: (frame: OwnerFrame) => void, bucky: (call: BuckyCall) => Promise<BuckyAnswer> = async () => unreachable("no Desk"), attach?: AttachFile) {
    this.turnOf = turnOf;
    this.emit = emit;
    this.bucky = bucky;
    this.attach = attach;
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
      const reply = await (server === "bucky" ? buckyAnswer(message, session, this.turnOf, this.bucky) : answer(message, session, this.turnOf, this.emit, this.attach));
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
