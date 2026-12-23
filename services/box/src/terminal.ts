// The owner's terminal on this machine: a conversation's own harness TUI on its native session, in a PTY, its bytes
// relayed over a socket to the Terminal the Desk opened. One writer: the supervisor's process for the session ends
// first, and nothing reopens it until the terminal closed and what was said in it is in the chat.
//
//   attach   claim the session from the supervisor (refused while a reply or background work runs), note where the
//            transcript stands, start the TUI in a PTY, dial the ticket, then say `view terminal`
//   detach   end the TUI, then send what was said after the start as backfill pages, each after the last one's ack;
//            the last page's ack gives the session back to the supervisor
// The journal holds the terminal's state, so a restart resumes its backfill.
import { type ChildProcess, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { BACKFILL_PAGE, type DeskFrame, HARNESS_NAMES, type HarnessId, type SessionId, TERMINAL_REDIAL_MS, TERMINAL_REDRAW } from "../../chat/src/wire.ts";
import { NO_CHOICE } from "./claude.ts";
import type { BoxConfig } from "./config.ts";
import type { Harness } from "./harness/harness.ts";
import { readRange, saidSince, sizeOf } from "./harness/transcripts.ts";
import type { Journal, TerminalEntry } from "./journal.ts";
import type { Backfill } from "./link.ts";
import type { MachineAuth } from "./machineauth.ts";
import type { OwnerChannel } from "./owner.ts";
import { readAhead } from "./readahead.ts";

export const PTY_HELPER = fileURLToPath(new URL("./pty.py", import.meta.url));
/** How long a TUI gets after its hang-up to save and exit before it is killed. */
export const HANGUP_GRACE_MS = 5_000;
/** Waits between dials of a ticket whose socket dropped while its TUI runs; the last one repeats. */
export const REDIAL_BACKOFF_MS = [250, 1_000, 3_000, 10_000];
/** How long a redraw holds the PTY one row short: long enough for the TUI to read that size before it is put back,
 * since it redraws only on a size that changed. */
export const REDRAW_NUDGE_MS = 150;
/** How often a terminal's transcript is read for a model the owner switched to in the TUI. */
export const MODEL_POLL_MS = 1_000;
/** What output a TUI may write while its socket is down: a screen's worth of redraws, not a build log. */
const HELD_OUTPUT_BYTES = 1 << 20;

export interface TerminalOut {
  emit(frame: Backfill): number | null;
  view(frame: { t: "view"; session: SessionId; writerEpoch: number; view: "chat" | "terminal"; reason: string | null }): void;
  switched(frame: { t: "switched"; session: SessionId; writerEpoch: number; model: string }): void;
}

export interface TerminalHost {
  claim(session: SessionId): Promise<string | null>;
  release(session: SessionId): void;
}

/** How the box dials a ticket: Node's WebSocket, which takes headers. */
export type Dial = (url: string, headers: Record<string, string>) => WebSocket;

export const dialWebSocket: Dial = (url, headers) => new WebSocket(url, { headers } as WebSocketInit);

interface Live {
  ticket: string;
  child: ChildProcess;
  socket: WebSocket | null;
  exited: Promise<void>;
}

interface Page {
  seq: number;
  cursor: string | null;
  more: boolean;
}

export class Terminals {
  private readonly live = new Map<SessionId, Live>();
  private readonly pages = new Map<SessionId, Page>();
  private readonly operations = new Map<SessionId, Promise<void>>();

  private readonly config: BoxConfig;
  private readonly journal: Journal;
  private readonly host: TerminalHost;
  private readonly harnesses: ReadonlyMap<HarnessId, Harness>;
  private readonly out: TerminalOut;
  private readonly context: () => { owner: OwnerChannel | null; machine: MachineAuth | null };
  private readonly spawner: typeof spawn;
  private readonly dial: Dial;
  private readonly now: () => number;

  constructor(parts: {
    config: BoxConfig;
    journal: Journal;
    host: TerminalHost;
    harnesses: ReadonlyMap<HarnessId, Harness>;
    out: TerminalOut;
    context: () => { owner: OwnerChannel | null; machine: MachineAuth | null };
    spawner?: typeof spawn;
    dial?: Dial;
    now?: () => number;
  }) {
    this.config = parts.config;
    this.journal = parts.journal;
    this.host = parts.host;
    this.harnesses = parts.harnesses;
    this.out = parts.out;
    this.context = parts.context;
    this.spawner = parts.spawner ?? spawn;
    this.dial = parts.dial ?? dialWebSocket;
    this.now = parts.now ?? Date.now;
  }

  attach(frame: Extract<DeskFrame, { t: "attach" }>, prepare?: () => Promise<void>): Promise<void> {
    return this.ordered(frame.session.id, () => this.open(frame, prepare));
  }

  private async open(frame: Extract<DeskFrame, { t: "attach" }>, prepare?: () => Promise<void>): Promise<void> {
    const session = frame.session.id;
    if (this.live.get(session)?.ticket === frame.ticket) return;
    const held = this.journal.terminal(session);
    if (held && (held.writerEpoch > frame.writerEpoch || (held.ticket === frame.ticket && held.state !== "attached"))) return;
    if (this.live.has(session)) await this.hangUp(session);
    const refuse = (reason: string) => this.out.view({ t: "view", session, writerEpoch: frame.writerEpoch, view: "chat", reason });
    const id = frame.session.harness ?? "claude";
    const harness = this.harnesses.get(id);
    if (!harness) return refuse(`This conversation runs on ${HARNESS_NAMES[id]}, which this machine does not have.`);
    const native = frame.standalone ? null : this.journal.native(session, id);
    if (native === null && !frame.standalone) return refuse("No native session is available for this conversation. Start a new session and open it in the terminal.");
    const why = await this.host.claim(session);
    if (why !== null) return refuse(why);
    let spec;
    try {
      await prepare?.();
      spec = harness.terminal({ session: frame.session, native, choice: frame.choice ?? NO_CHOICE, ...this.context() });
    } catch (error) {
      this.host.release(session);
      return refuse((error as Error).message);
    }
    const again = held?.ticket === frame.ticket ? held : null;
    const start = again ? again.start : native === null ? null : (harness.transcript(native).at(-1)?.id ?? null);
    this.journal.record({ k: "terminal", session, harness: id, native, writerEpoch: frame.writerEpoch, ticket: frame.ticket, start, since: again?.since ?? this.now(), state: "attached", cursor: null });
    void readAhead(harness.reads());
    const child = this.spawner("python3", ["-I", PTY_HELPER, String(frame.cols), String(frame.rows), "--", ...spec.argv], {
      cwd: spec.cwd,
      env: { ...spec.env, TERM: "xterm-256color", COLORTERM: "truecolor" },
      detached: true,
      stdio: ["pipe", "pipe", "pipe", "pipe"],
    });
    const exited = new Promise<void>((resolve) => {
      child.once("close", () => resolve());
      child.once("error", () => resolve());
    });
    const live: Live = { ticket: frame.ticket, child, socket: null, exited };
    if (native !== null) void exited.then(watchModel(harness, native, (model) => this.out.switched({ t: "switched", session, writerEpoch: frame.writerEpoch, model })));
    const pending: Buffer[] = [];
    let heldBytes = 0;
    const show = (chunk: Buffer) => {
      if (live.socket?.readyState === WebSocket.OPEN) live.socket.send(chunk);
      else if (heldBytes + chunk.length <= HELD_OUTPUT_BYTES) {
        pending.push(chunk);
        heldBytes += chunk.length;
      }
    };
    child.stdout?.on("data", show);
    child.stderr?.on("data", show);
    child.stdin?.on("error", () => {});
    const control = child.stdio[3] as NodeJS.WritableStream | null;
    control?.on("error", () => {});
    let size = { cols: frame.cols, rows: frame.rows };
    const setSize = (cols: number, rows: number) => control?.write(`${cols} ${rows}\n`);
    const redraw = () => {
      setSize(size.cols, size.rows > 1 ? size.rows - 1 : size.rows + 1);
      setTimeout(() => setSize(size.cols, size.rows), REDRAW_NUDGE_MS);
    };
    let failed = 0;
    let downSince: number | null = null;
    const connect = () => {
      const socket = this.dial(new URL(`/v1/box/terminal/${frame.ticket}`, this.config.desk).href, { Authorization: `Bearer ${this.config.botToken}` });
      socket.binaryType = "arraybuffer";
      live.socket = socket;
      socket.onopen = () => {
        failed = 0;
        downSince = null;
        for (const chunk of pending.splice(0)) socket.send(chunk);
        heldBytes = 0;
        this.out.view({ t: "view", session, writerEpoch: frame.writerEpoch, view: "terminal", reason: null });
      };
      socket.onmessage = (event) => {
        if (typeof event.data === "string") {
          if (event.data === TERMINAL_REDRAW) return redraw();
          const asked = resize(event.data);
          if (asked) {
            size = asked;
            setSize(asked.cols, asked.rows);
          }
        } else child.stdin?.write(Buffer.from(event.data as ArrayBuffer));
      };
      socket.onclose = (event) => {
        if (live.socket !== socket || this.live.get(session) !== live) return;
        live.socket = null;
        downSince ??= this.now();
        if (event.code === 1000 || this.now() - downSince >= TERMINAL_REDIAL_MS) return hangUp(child);
        setTimeout(() => {
          if (this.live.get(session) === live && live.socket === null) connect();
        }, REDIAL_BACKOFF_MS[Math.min(failed++, REDIAL_BACKOFF_MS.length - 1)]);
      };
      socket.onerror = () => {};
    };
    void exited.then(() => {
      if (this.live.get(session) === live) this.live.delete(session);
      const socket = live.socket;
      live.socket = null;
      if (socket?.readyState === WebSocket.OPEN || socket?.readyState === WebSocket.CONNECTING) socket.close(1000, "ended");
    });
    this.live.set(session, live);
    connect();
  }

  /** The terminal ended: end the TUI, then write back what was said in it. A session this machine never attached gets
   * one empty last page, so the Desk gives it back all the same. */
  detach(frame: Extract<DeskFrame, { t: "detach" }>): Promise<void> {
    return this.ordered(frame.session, () => this.close(frame));
  }

  private async close(frame: Extract<DeskFrame, { t: "detach" }>): Promise<void> {
    const held = this.journal.terminal(frame.session);
    if (!held || held.writerEpoch !== frame.writerEpoch) {
      if (held && held.writerEpoch > frame.writerEpoch) return;
      this.out.emit({ t: "backfill", session: frame.session, harness: this.journal.harnessOf(frame.session) ?? "claude", writerEpoch: frame.writerEpoch, after: null, cursor: null, more: false, messages: [] });
      return;
    }
    if (held.state === "done") return;
    if (held.state === "attached") {
      await this.hangUp(frame.session);
      this.journal.record({ ...held, state: "detached" });
    }
    if (!this.pages.has(frame.session)) this.page(frame.session);
  }

  private ordered(session: SessionId, work: () => Promise<void>): Promise<void> {
    const operation = (this.operations.get(session) ?? Promise.resolve()).catch(() => {}).then(work);
    this.operations.set(session, operation);
    return operation.finally(() => {
      if (this.operations.get(session) === operation) this.operations.delete(session);
    });
  }

  /** The Desk's cursor is not where the box's page started: page again from it. */
  resend(frame: Extract<DeskFrame, { t: "resend" }>): void {
    const held = this.journal.terminal(frame.session);
    if (!held || held.writerEpoch !== frame.writerEpoch || held.state !== "detached") return;
    this.pages.delete(frame.session);
    this.journal.record({ ...held, cursor: frame.after });
    this.page(frame.session);
  }

  /** The Desk committed pages through `seq`: send each session's next page, or give it back after its last. */
  acked(seq: number): void {
    for (const [session, page] of [...this.pages]) {
      if (page.seq > seq) continue;
      this.pages.delete(session);
      const held = this.journal.terminal(session);
      if (!held || held.state !== "detached") continue;
      this.journal.record({ ...held, cursor: page.cursor, state: page.more ? "detached" : "done" });
      if (page.more) this.page(session);
      else {
        this.host.release(session);
        this.out.view({ t: "view", session, writerEpoch: held.writerEpoch, view: "chat", reason: null });
      }
    }
  }

  /** The link opened (after a restart, or a drop): a page still unacked goes out again with the journal's other
   * frames; a backfill with none in flight sends its next. */
  opened(): void {
    for (const frame of this.journal.unacked()) {
      if (frame.t === "backfill") this.pages.set(frame.session, { seq: frame.seq, cursor: frame.cursor, more: frame.more });
    }
    for (const held of this.journal.openTerminals()) {
      if (held.state === "detached" && !this.pages.has(held.session)) this.page(held.session);
    }
  }

  /** A TUI runs, or a backfill is not done: the machine stays awake and keeps its link. */
  busy(): boolean {
    return this.live.size > 0 || this.journal.openTerminals().some((t) => t.state === "detached");
  }

  async shutdown(): Promise<void> {
    await Promise.all([...this.live.keys()].map((session) => this.hangUp(session)));
  }

  private page(session: SessionId): void {
    const held = this.journal.terminal(session) as TerminalEntry;
    const harness = this.harnesses.get(held.harness);
    const said = harness && held.native !== null ? saidSince(harness.transcript(held.native), held.cursor ?? held.start, held.since) : [];
    const messages = said.slice(0, BACKFILL_PAGE);
    const more = said.length > BACKFILL_PAGE;
    const cursor = messages.at(-1)?.id ?? held.cursor ?? held.start;
    const seq = this.out.emit({ t: "backfill", session, harness: held.harness, writerEpoch: held.writerEpoch, after: held.cursor, cursor, more, messages });
    if (seq !== null) this.pages.set(session, { seq, cursor, more });
  }

  private async hangUp(session: SessionId): Promise<void> {
    const live = this.live.get(session);
    if (!live) return;
    hangUp(live.child);
    await live.exited;
  }
}

/** Hang up the PTY's process group, as closing a terminal window does, and kill it if it lingers. */
function hangUp(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
  signal(child.pid, "SIGHUP");
  const timer = setTimeout(() => signal(child.pid!, "SIGKILL"), HANGUP_GRACE_MS);
  child.once("close", () => clearTimeout(timer));
}

function signal(pid: number, name: NodeJS.Signals): void {
  try {
    process.kill(-pid, name);
  } catch {
    // already gone
  }
}

/** Each model the transcript names after the watch began, by the owner's `/model` in the TUI or a reply run on it, to
 * `told` when it is not the last one told. Only lines written since count, so the chat's pick before the terminal
 * opened stands until the TUI changes it. Returns the stop. */
function watchModel(harness: Harness, native: string, told: (model: string) => void): () => void {
  let file = harness.transcriptFile(native);
  let read = sizeOf(file);
  let partial = "";
  let last: string | null = null;
  const timer = setInterval(() => {
    file ??= harness.transcriptFile(native);
    const size = sizeOf(file);
    if (file === null || size === read) return;
    if (size < read) {
      read = 0;
      partial = "";
    }
    const text = partial + readRange(file, read, size);
    read = size;
    const end = text.lastIndexOf("\n") + 1;
    partial = text.slice(end);
    const model = harness.modelIn(text.slice(0, end));
    if (model !== null && model !== last) told((last = model));
  }, MODEL_POLL_MS);
  return () => clearInterval(timer);
}

function resize(text: string): { cols: number; rows: number } | null {
  try {
    const v = JSON.parse(text) as { cols?: unknown; rows?: unknown };
    const ok = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0 && n <= 1000;
    return ok(v.cols) && ok(v.rows) ? { cols: v.cols, rows: v.rows } : null;
  } catch {
    return null;
  }
}
