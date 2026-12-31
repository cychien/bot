// The bot's own way to reach the owner: an MCP server named `chat` on localhost, offered to every Claude Code session
// the box starts. `ask_user` puts a question card in the owner's chat and `notify_user` a note, each with a push; both
// are durable frames to the Desk, tied to the session's running turn. Claude Code in print mode has no AskUserQuestion,
// so this is how a bot asks. `open_screen` turns on the screen that the owner can watch and use (desktop/desktop.ts), and
// `open_worktree` gives a conversation a folder of its own for a change to a repository (worktrees/worktrees.ts).
import { randomBytes, timingSafeEqual } from "node:crypto";
import { type IncomingMessage, type Server, createServer } from "node:http";
import { type BuckyAnswer, type BuckyCall, CONTEXT_LIMIT, OPTIONS_LIMIT, QUESTION_LIMIT, SCREEN_SIZE, SHARE_KINDS, shareKind, type SessionId, type TurnId } from "../../chat/src/wire.ts";
import { unreachable } from "./bucky.ts";
import type { Emit } from "./claude.ts";
import { refused } from "./desktop/chrome.ts";
import { CDP_PORT, DISPLAY, OWNERS_CDP_PORT } from "./desktop/desktop.ts";
import type { Visit, Way } from "./desktop/visits.ts";
import { type Rpc, buckyAnswer, rpc, text } from "./mcp.ts";
import { BEFORE_SIGN_IN, KEY_CONSENT } from "./toolGuides.ts";

/** Where a session reaches the server, and the secret it shows, which Claude Code reads from BOX_CHAT_SECRET. */
export interface OwnerChannel {
  url: string;
  secret: string;
}

export const SECRET_ENV = "BOX_CHAT_SECRET";
/** How long a harness waits for one of the `chat` tools. A large file takes minutes to attach, and both give up after one
 * unless told otherwise. */
export const CHAT_TOOL_MS = 15 * 60_000;

const SCREEN_ACTIONS = ["connect", "browser_only", "owner_choice", "other"] as const;
const SCREEN_ACTION_GUIDE = "Required for either screen. Use connect only for a step needed to set up reusable access (explain the grant in context). For a token the owner can enter directly, send request_connector instead. Use browser_only for a confirmed limitation of the service or account (explain in context), owner_choice if the owner explicitly wants browser access only, or other for non-login actions like a CAPTCHA or payment.";

export const TOOLS = [
  {
    name: "ask_user",
    description:
      "Ask the owner a question in their chat app, and notify their phone. Use this card when a decision or missing information blocks the task. When the answer is a choice, give 2 to 8 short options; the owner can also type an answer of their own. The owner decides from this card, often on a phone, so put what you found and what each option means in `context`. Then end your turn: the owner's answer arrives as their next message.",
    inputSchema: {
      type: "object",
      properties: {
        question: { type: "string", description: "The question, complete enough to answer from a phone." },
        context: { type: "string", description: "Markdown shown with the question: the findings, risks and trade-offs the owner needs to answer well. Leave it out when the question says it all." },
        options: { type: "array", items: { type: "string" }, maxItems: OPTIONS_LIMIT, description: "Short answers to tap." },
        share: { type: "string", enum: SHARE_KINDS, description: "Request one missing input in a direct owner chat. Explain the need in question. Use location for an approximate position for the current request, photo for an image, or files for attachments. The owner can type an alternative or skip. Set screen false and omit options." },
        multiSelect: { type: "boolean", description: "Whether the owner may pick several options." },
        screen: { type: "boolean", description: "Whether the owner first has to act on this computer's screen. If true, set screenAction. The card then has a button that opens the screen. Give an option to tap once it is done, in their language." },
        screenAction: { type: "string", enum: SCREEN_ACTIONS, description: SCREEN_ACTION_GUIDE },
        onOwnersComputer: { type: "boolean", description: "Set this, with screen false, when that waits in your Chrome on the owner's computer (open_screen says when a page is there). The card then has a button that shows it on that computer." },
      },
      required: ["question", "screen"],
    },
  },
  {
    name: "notify_user",
    description:
      "Send the owner an Inbox item, a chat note and a push notification, and keep working. Use it when the owner needs to act while you continue, such as reviewing a pull request, signing in or paying. Never use for progress, completion, monitoring results or requests already shown as questions or cards.",
    inputSchema: {
      type: "object",
      properties: { message: { type: "string", description: "What the owner needs to do, in one or two sentences." } },
      required: ["message"],
    },
  },
  {
    name: "open_screen",
    description:
      "Turn on this computer's screen, which the owner can watch and use from the chat, and learn how to drive it. Include url to open a page in Chrome and read its contents, including after sign-in. Without url you only start the screen. Reuse existing sign-ins. Use it for a site that refuses a headless browser, for desktop programs, and whenever the owner wants to watch. " + BEFORE_SIGN_IN,
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "An http or https page to open." },
        onOwnersComputer: { type: "boolean", description: "Open url in Chrome on the owner's computer at once, where they lend it. A page that refuses this machine goes there by itself: set this for one that turns it away in its own words." },
      },
    },
  },
  {
    name: "attach_file",
    description: "Send a finished file to the chat, right after what you wrote last. The owner can preview supported files in chat or download the original. For interactive previews, use a self-contained HTML file with inline styles, scripts and embedded assets. External resources are blocked.",
    _meta: { "anthropic/alwaysLoad": true },
    inputSchema: {
      type: "object",
      properties: { path: { type: "string", description: "Path to one file in the bot's workspace, relative or absolute." } },
      required: ["path"],
    },
  },
  {
    name: "open_worktree",
    description:
      "Get a folder of your own for a change to a git repository: a git worktree with its own branch, ports and address, so that chats working on the same repository never touch each other's files. Call it before the first change to a repository in a chat, then do everything for that change there. Reading a repository needs none. The same name returns the same folder. Use another name for a separate change.",
    _meta: { "anthropic/alwaysLoad": true },
    inputSchema: {
      type: "object",
      properties: {
        repo: { type: "string", description: "The repository's folder in the workspace, relative or absolute." },
        name: { type: "string", description: "For a new change: a short name such as fix-login, which names the branch and the folder. It begins from the newest default branch." },
        from: { type: "string", description: "With name: another branch or commit to begin from." },
        continue: { type: "string", description: "Instead of name, to go on with a change that exists: its branch, #12 or a pull request's URL." },
      },
      required: ["repo"],
    },
  },
] as const;

export type OwnerFrame = Extract<Emit, { t: "ask" | "notify" }>;
type AttachFile = (turn: TurnId, path: string) => Promise<BuckyAnswer>;
type OpenWorktree = (session: SessionId, args: Record<string, unknown>) => Promise<BuckyAnswer>;

/** The machine's screen, for the bot. */
export interface Screen {
  /** What `url` shows once it is open there, or null while it shows nothing. */
  open(session: string, url: string | null): Promise<Visit | null>;
  /** What `url` shows in Chrome on the owner's computer, or null when that did not answer. */
  openThere(url: string): Promise<Visit | null>;
  /** Whether the owner lends their connection to it. */
  lent(): boolean;
  /** Whether they lend Chrome on their computer, and it can be had now. */
  chrome(): "lent" | "away" | "not lent";
  /** The owner was asked to act on it. */
  asked(): void;
}

/** A harness gives a tool about a minute, which the first use on a machine can take. */
const SCREEN_WAIT_MS = 45_000;

/** What the owner taps once they did what they were asked to do. */
const DONE = "Done";

const WAYS: Record<Way, string> = {
  direct: "",
  owner: " The site refuses this machine's address, so Chrome reaches it through the owner's computer.",
  away: " The site refuses this machine's address. It opens through the owner's computer, which is not connected now: the page loads by itself once Bucky is open there.",
  refused: " The site refused the owner's connection as well.",
  there: "",
};

/** What else there is for a page that turned this machine away. */
const ELSEWHERE: Record<ReturnType<Screen["chrome"]>, string> = {
  lent: " Chrome on the owner's computer did not answer.",
  away: " Such a site often opens in Chrome on the owner's computer, which they lend you, but Bucky is not open there now.",
  "not lent": " Such a site often opens in Chrome on the owner's own Mac. They can let you use it in Settings of the Bucky app for the Mac.",
};

/** In the page's own words, which may be that the site turned the bot away. */
function shows(url: string, visit: Visit | null): string {
  if (!visit) return `Chrome is still opening ${url}.`;
  const { page, way } = visit;
  const says = page.text && ` It says: ${JSON.stringify(page.text)}`;
  if (page.url.startsWith("chrome-error:")) return `Chrome could not open ${url}.${WAYS[way] || says}`;
  const state = [page.status && `HTTP ${page.status}`, !page.loaded && "still loading"].filter(Boolean).join(", ");
  return `Chrome shows ${page.url}${state && ` (${state})`}${page.title && `, titled ${JSON.stringify(page.title)}`}.${says}${WAYS[way]}`;
}

const LENT = "A page that refuses this machine loads again through the owner's computer by itself, within a few seconds. ";

const onScreen = (lent: boolean) =>
  `The screen is on: DISPLAY=${DISPLAY}, ${SCREEN_SIZE.width}x${SCREEN_SIZE.height}. The owner can watch and use it from the chat. ` +
  `Drive Chrome over CDP at http://127.0.0.1:${CDP_PORT}, for example with connectOverCDP of the npm package playwright-core, and desktop programs with xdotool and scrot. ` +
  (lent ? LENT : "") +
  "Leave Chrome running, so its pages are there for the owner and your next turn. " +
  BEFORE_SIGN_IN + " " +
  "For a step only the owner can take, leave the page open on it, call ask_user with screen true and the matching screenAction, then end your turn.";

const THERE =
  `That is Chrome on the owner's computer, a window of your own with its own sign-ins. Drive it over CDP at http://127.0.0.1:${OWNERS_CDP_PORT}, for example with connectOverCDP of the npm package playwright-core. ` +
  "Use it for this site only, and leave the page open for your next turn. No file can be uploaded or downloaded there. " +
  BEFORE_SIGN_IN + " " +
  "It is not on the screen that the owner opens from the chat. For a step only they can take, leave the page open on it, call ask_user with screen false, onOwnersComputer true and the matching screenAction, then end your turn. The card shows them where it is.";

async function openScreen(session: string, args: Record<string, unknown>, screen: Screen | undefined) {
  if (!screen) return text("This machine has no screen.", true);
  let url: string | null = null;
  if (args.url !== undefined) {
    const asked = typeof args.url === "string" && URL.canParse(args.url) ? new URL(args.url) : null;
    if (asked?.protocol !== "https:" && asked?.protocol !== "http:") return text("url takes a complete http or https address.", true);
    url = asked.href;
  }
  const there = url !== null && args.onOwnersComputer === true;
  if (there && screen.chrome() !== "lent") return text(`It was not opened.${ELSEWHERE[screen.chrome()]}`, true);
  try {
    const late = new Promise<"late">((tell) => setTimeout(tell, SCREEN_WAIT_MS, "late").unref());
    const visit = await Promise.race([there ? screen.openThere(url!) : screen.open(session, url), late]);
    if (visit === "late") return text("The screen is still being set up, which takes about a minute the first time. Call open_screen again.");
    if (there && !visit) return text(`It was not opened.${ELSEWHERE.lent} Try again.`, true);
    if (visit?.way === "there") return text(`${shows(url!, visit)}\n\n${THERE}`);
    const on = onScreen(screen.lent());
    return text(url === null ? on : `${shows(url, visit)}${visit && visit.way !== "away" && refused(visit.page) ? ELSEWHERE[screen.chrome()] : ""}\n\n${on}`);
  } catch (error) {
    return text(`The screen could not be turned on. ${(error as Error).message}`, true);
  }
}

export const DECIDE =
  "Nothing was asked. The owner left this work to you and is away until it is done, so decide it yourself. Take what serves the request and is easiest to undo, go on, and tell your choice and the reason where you report the work. " +
  "For something only the owner can give, such as access or a credential, call notify_user once and finish what does not depend on it.";

/** One JSON-RPC message to `chat` from `session`'s harness. `unattended`: the owner left its work to the bot, which then
 * asks them only for a step that nobody else can take. */
export function answer(message: Rpc, session: string, turnOf: (session: string) => TurnId | null, emit: (frame: OwnerFrame) => void, attach?: AttachFile, screen?: Screen, unattended = false, openWorktree?: OpenWorktree): object | Promise<object> | null {
  const r = rpc(message, "chat", TOOLS);
  if ("done" in r) return r.done;
  const reply = (result: object) => ({ jsonrpc: "2.0", id: r.id, result });
  if (r.name === "open_worktree") {
    if (!openWorktree) return reply(text("This machine has no worktrees.", true));
    return openWorktree(session, r.args).then((made) => reply(text(made.text, !made.ok)));
  }
  const turn = turnOf(session);
  if (turn === null) return reply(text("No turn of this session is running, so the owner cannot be reached this way now.", true));
  if (r.name === "attach_file") {
    const path = typeof r.args.path === "string" ? r.args.path : "";
    if (!path.trim()) return reply(text("attach_file needs the path to a finished file.", true));
    if (!attach) return reply(text("File delivery is unavailable on this machine.", true));
    return attach(turn, path).then(result => reply(text(result.text, !result.ok)));
  }
  if (r.name === "open_screen") return openScreen(session, r.args, screen).then(reply);
  if (r.name === "ask_user" && unattended && r.args.screen !== true && r.args.onOwnersComputer !== true) return reply(text(DECIDE, true));
  return reply(call(r.name, r.args, turn, emit, screen));
}

function call(name: string, args: Record<string, unknown>, turn: TurnId, emit: (frame: OwnerFrame) => void, screen: Screen | undefined) {
  if (name === "ask_user") {
    const question = typeof args.question === "string" ? args.question.trim() : "";
    if (!question) return text("ask_user needs a question.", true);
    if (question.length > QUESTION_LIMIT) return text(`A question takes at most ${QUESTION_LIMIT} characters. Put the rest in context.`, true);
    const context = typeof args.context === "string" ? args.context.trim() : "";
    if (context.length > CONTEXT_LIMIT) return text(`context takes at most ${CONTEXT_LIMIT} characters. Keep what the owner needs to answer.`, true);
    const options = Array.isArray(args.options) ? args.options.filter((o): o is string => typeof o === "string" && o.trim() !== "").map((o) => o.trim()) : [];
    if (options.length > OPTIONS_LIMIT) return text(`ask_user takes at most ${OPTIONS_LIMIT} options.`, true);
    if (screen && typeof args.screen !== "boolean") return text("Say with screen, true or false, whether the owner first has to do something on this computer's screen.", true);
    const share = args.share;
    if (share !== undefined && (!shareKind(share) || args.screen !== false || args.onOwnersComputer || options.length || args.multiSelect)) {
      return text("Use one of " + SHARE_KINDS.join(", ") + " with screen false and no options, multiSelect or onOwnersComputer.", true);
    }
    if (args.screen === true || args.onOwnersComputer === true) {
      if (!SCREEN_ACTIONS.some(action => action === args.screenAction)) {
        return text(`Nothing was asked. ${BEFORE_SIGN_IN} Set screenAction. ${SCREEN_ACTION_GUIDE}`, true);
      }
      if (args.screenAction === "connect" && !context) {
        return text(`Nothing was asked. Describe the connection in context. ${KEY_CONSENT} If the owner can enter a token directly, send request_connector.`, true);
      }
      if (args.screenAction === "browser_only" && !context) {
        return text("Nothing was asked. Check the official docs and explain in context why a lasting connection cannot do this task. A missing connector or expired session alone is not a reason.", true);
      }
    }
    const here = screen !== undefined && args.screen === true;
    const there = !here && args.onOwnersComputer === true && screen !== undefined && screen.chrome() !== "not lent";
    if (here) screen.asked();
    if ((here || there) && options.length === 0) options.push(DONE);
    emit({ t: "ask", turn, question, ...(context ? { context } : {}), options, multi: args.multiSelect === true && options.length > 1, ...(here ? { screen: true } : {}), ...(there ? { chrome: true } : {}), ...(share ? { share } : {}) });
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
  private readonly screen?: Screen;
  private readonly unattended: (session: string) => boolean;
  private readonly openWorktree?: OpenWorktree;

  constructor(turnOf: (session: string) => TurnId | null, emit: (frame: OwnerFrame) => void, bucky: (call: BuckyCall) => Promise<BuckyAnswer> = async () => unreachable("no Desk"), attach?: AttachFile, screen?: Screen, unattended: (session: string) => boolean = () => false, openWorktree?: OpenWorktree) {
    this.turnOf = turnOf;
    this.emit = emit;
    this.bucky = bucky;
    this.attach = attach;
    this.screen = screen;
    this.unattended = unattended;
    this.openWorktree = openWorktree;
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
      const reply = await (server === "bucky" ? buckyAnswer(message, session, this.turnOf, this.bucky) : answer(message, session, this.turnOf, this.emit, this.attach, this.screen, this.unattended(session), this.openWorktree));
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
