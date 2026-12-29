// Claude Code as a harness: one `claude -p --input-format stream-json` process per session, fed one turn at a time on
// stdin, its stream-json read through ../claude.ts.
import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import type { ModelChoice, Outcome, Step, TurnId } from "../../../chat/src/wire.ts";
import { Background as Tasks } from "../background.ts";
import { join } from "node:path";
import { homedir } from "node:os";
import { FRESH_READING, INITIALIZE_LINE, INTERRUPT_LINE, LIMIT, SEND_NOW_LINE, type Reading, type StreamMessage, childEnv, choiceArgs, choiceLines, controlLine, inTerminal, limitResetsAt, mcpConfig, parseLine, spawnSpec, translate, userLine } from "../claude.ts";
import { SECRET_ENV } from "../owner.ts";
import { CARRY_ON, botHome, claudeArgs, isCommand } from "../home.ts";
import { claudeMessages, claudeModel, claudeTranscript, readText } from "./transcripts.ts";
import type { BoxConfig } from "../config.ts";
import type { MachineAuth } from "../machineauth.ts";
import type { BackfillMessage } from "../../../chat/src/wire.ts";
import { NativeInteraction, STOP_GRACE_MS, UNSUPPORTED_REQUEST, sessionEnv, type Background, type Catalog, type CloseMode, type Harness, type HarnessEvent, type HarnessSession, type OpenSpec, type TerminalOpen, type TerminalSpec, type TurnInput } from "./harness.ts";

export const END_GRACE_MS = 10_000;
/** A command moved to the background gives the turn back within a second, which then reads what it was offered. */
const READ_ON_MS = 1_500;
/** Claude Code can move a command to the background once it has run for 3 s, and says so then. */
const MOVABLE_MS = 3_500;
const TAIL_LIMIT = 4000;

export class ClaudeHarness implements Harness {
  readonly id = "claude" as const;
  private catalogKnown = false;
  private readonly config: BoxConfig;
  private readonly spawner: typeof spawn;
  private readonly now: () => number;
  private readonly env: NodeJS.ProcessEnv;

  constructor(config: BoxConfig, spawner: typeof spawn = spawn, now: () => number = Date.now, env: NodeJS.ProcessEnv = process.env) {
    this.config = config;
    this.spawner = spawner;
    this.now = now;
    this.env = env;
  }

  async catalog(machine: MachineAuth | null): Promise<Catalog | null> {
    if (this.catalogKnown || this.env.BOX_MANAGED !== "1") return null;
    const env = childEnv(this.env, this.config.modelAuth, this.config, machine);
    const child = this.spawner(this.config.claude, [
      "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
      "--no-session-persistence", "--session-id", randomUUID(),
    ], { cwd: this.config.project.dir, env, stdio: ["pipe", "pipe", "ignore"] });
    const found = await new Promise<Catalog | null>((resolve) => {
      child.once("error", () => resolve(null));
      child.once("close", () => resolve(null));
      child.stdin?.on("error", () => {});
      createInterface({ input: child.stdout! }).on("line", (line) => {
        const message = parseLine(line);
        if (message?.type === "models") resolve({ models: message.models, defaultModel: null });
      });
      const timeout = setTimeout(() => resolve(null), 15_000);
      child.once("close", () => clearTimeout(timeout));
      child.stdin?.write(INITIALIZE_LINE);
    });
    child.kill("SIGTERM");
    if (found) this.catalogKnown = true;
    return found;
  }

  terminal(spec: TerminalOpen): TerminalSpec {
    return {
      argv: [this.config.claude, ...(spec.native === null ? [] : ["--resume", spec.native]), "--mcp-config", mcpConfig(this.config, spec.session.id, spec.owner), ...claudeArgs(botHome(this.env.HOME ?? homedir()), !!spec.owner), ...choiceArgs(spec.choice)],
      env: { ...childEnv(sessionEnv(this.env, spec.session), this.config.modelAuth, this.config, spec.machine), ...(spec.owner ? { [SECRET_ENV]: spec.owner.secret } : {}) },
      cwd: this.config.project.dir,
    };
  }

  transcript(native: string): BackfillMessage[] {
    return claudeMessages(readText(this.transcriptFile(native)));
  }

  transcriptFile(native: string): string | null {
    return claudeTranscript(this.env.CLAUDE_CONFIG_DIR ?? join(this.env.HOME ?? homedir(), ".claude"), native);
  }

  modelIn(text: string): string | null {
    return claudeModel(text);
  }

  async reads(): Promise<string[]> {
    return [];
  }

  open(spec: OpenSpec, on: (event: HarnessEvent) => void): HarnessSession {
    const argv = spawnSpec(this.config, spec.session, spec.resume, sessionEnv(this.env, spec.session), spec.owner, spec.choice, spec.machine);
    return new ClaudeSession(spec.session.id, argv, spec.choice, this.spawner, this.now, (event) => {
      if (event.t === "catalog") {
        if (this.catalogKnown) return;
        this.catalogKnown = true;
      }
      on(event);
    });
  }
}

class ClaudeSession implements HarnessSession {
  readonly harness = "claude" as const;
  readonly native: string;
  private ready = false;
  private readonly child: ChildProcess;
  private readonly tasks: Tasks;
  private inflight: TurnId | null = null;
  /** The message that the turn in flight begins with. */
  private asked: string | null = null;
  /** The messages offered to a running turn, until Claude Code reads them. */
  private offered: { turn: TurnId; uuid: string; command: boolean }[] = [];
  /** Those of them that the turn in flight is to read now, while one is unread: `request` asked for its running command
   * to go on in the background, `moved` says that one did, and `cut` ends the turn if it still does not read. */
  private push: { turns: Set<TurnId>; request: string; moved: boolean; cut?: NodeJS.Timeout } | null = null;
  /** When each command of the turn in flight that still runs began. */
  private readonly shells = new Map<string, number>();
  /** Claude Code ends the turn in flight for the messages it has not read. */
  private cut = false;
  /** The box's own words behind the messages a turn was cut for. */
  private carryOn: string | null = null;
  private readonly interaction = new NativeInteraction();
  private reading: Reading = FRESH_READING;
  private choice: ModelChoice;
  /** Claude Code tries a model before it takes it, so a switch can fail with the network. */
  private switching: { request: string; from: string | null } | null = null;
  private active: number;
  /** Claude Code said it started (its first system init): every later init with no turn in flight opens one it started
   * itself. */
  private initialized = false;
  private ending: "stop" | "wait" | "now" | null = null;
  private gone = false;
  /** The last lines that were not stream-json, and stderr: where Claude Code says why it refused. */
  private tail = "";
  private readonly closed: Promise<void>;
  private readonly now: () => number;
  private readonly on: (event: HarnessEvent) => void;

  constructor(native: string, spec: ReturnType<typeof spawnSpec>, choice: ModelChoice, spawner: typeof spawn, now: () => number, on: (event: HarnessEvent) => void) {
    this.native = native;
    this.now = now;
    this.on = on;
    this.choice = choice;
    this.active = now();
    this.tasks = new Tasks(now);
    // Its own process group (`detached`, never unref'd), so a Stop ends what it started too.
    this.child = spawner(spec.argv[0]!, spec.argv.slice(1), { cwd: spec.cwd, env: spec.env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
    const child = this.child;
    child.stdin?.on("error", () => {});
    child.stdin?.write(INITIALIZE_LINE);
    child.stderr?.setEncoding("utf8").on("data", (text: string) => this.keep(text));
    createInterface({ input: child.stdout! }).on("line", (line) => this.read(line));
    this.closed = new Promise((resolve) => {
      let done = false;
      const close = (code: number | null, signal: NodeJS.Signals | null) => {
        if (done) return;
        done = true;
        this.exited(code, signal);
        resolve();
      };
      // A spawn that failed (no such binary) may never emit close.
      child.on("error", (error) => {
        this.keep(`${error.message}\n`);
        if (child.pid === undefined) close(null, null);
      });
      // close, not exit: it comes after stdout ended, so a last result line is read before the turn is judged cut off.
      child.on("close", close);
    });
  }

  send(input: TurnInput): void {
    this.inflight = input.turn;
    this.reading = { ...this.reading, turn: input.turn, started: false };
    this.active = this.now();
    this.choose(input.choice ?? this.choice);
    // A message offered to the last turn is already in Claude Code's own queue: written again, it would run twice.
    const queued = this.offered.find((o) => o.turn === input.turn);
    this.asked = queued?.uuid ?? randomUUID();
    if (!queued) this.child.stdin?.write(userLine(input.content, this.asked));
    this.offered = this.offered.filter((o) => o !== queued);
  }

  choose(choice: ModelChoice): void {
    const request = randomUUID();
    const lines = choiceLines(this.choice, choice, request);
    if (choice.model !== this.choice.model) this.switching = { request, from: this.switching ? this.switching.from : this.choice.model };
    this.choice = choice;
    if (lines) this.child.stdin?.write(lines);
  }

  /** Claude Code reads the messages written during a turn between two of its tool calls, as its own prompt box does, and
   * runs those it had no chance to read, or a slash command, as the next turn. */
  steer({ turn, content, choice }: TurnInput): void {
    if (this.inflight === null || this.ending !== null || this.offered.some((o) => o.turn === turn)) return;
    if (choice) this.choose(choice);
    const uuid = randomUUID();
    this.offered.push({ turn, uuid, command: isCommand(content) });
    this.child.stdin?.write(userLine(content, uuid));
  }

  /** As the "send now" of Claude Code's own prompt box: the running command goes on in the background, and the turn reads
   * on beside it. Where none does, or the turn still does not read, it is cut. */
  steerNow(turns: TurnId[]): boolean {
    const held = turns.filter((turn) => this.offered.some((o) => o.turn === turn));
    if (!held.length || this.inflight === null || this.ending !== null) return false;
    if (this.push) for (const turn of held) this.push.turns.add(turn);
    else {
      this.push = { turns: new Set(held), request: "", moved: false };
      this.moveOn(this.push);
    }
    return true;
  }

  private moveOn(push: NonNullable<ClaudeSession["push"]>): void {
    push.request = randomUUID();
    this.child.stdin?.write(controlLine({ subtype: "background_tasks" }, push.request));
  }

  private answered({ id, cut, failed }: Extract<StreamMessage, { type: "control" }>): void {
    if (cut) this.cut = true;
    if (this.switching && id === this.switching.request) {
      if (failed) this.choice = { ...this.choice, model: this.switching.from };
      this.switching = null;
      return;
    }
    const push = this.push;
    if (!push || id !== push.request) return;
    this.cutAfter(push, push.moved ? READ_ON_MS : Math.max(0, ...[...this.shells.values()].map((began) => began + MOVABLE_MS - this.now())));
  }

  private cutAfter(push: NonNullable<ClaudeSession["push"]>, ms: number): void {
    const cut = () => {
      if (this.push !== push || this.ending !== null) return;
      const carryOn = this.offered.some((o) => o.command) ? "" : userLine(CARRY_ON, (this.carryOn = randomUUID()));
      this.child.stdin?.write(carryOn + SEND_NOW_LINE);
    };
    clearTimeout(push.cut);
    if (ms) push.cut = setTimeout(cut, ms).unref();
    else cut();
  }

  /** Claude Code writes a turn it ends itself to the session; one killed under it is lost from there. */
  interrupt(): void {
    if (this.ending !== null) return;
    this.ending = "stop";
    if (this.inflight === null || !this.reading.started) return this.signal("SIGTERM");
    this.child.stdin?.write(INTERRUPT_LINE);
    const timer = setTimeout(() => this.signal("SIGTERM"), STOP_GRACE_MS);
    this.child.once("exit", () => clearTimeout(timer));
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  background(stuckMs: number): Background {
    const offered = this.offered.length > 0;
    return { working: offered || this.tasks.pending(), holds: offered || this.tasks.holds(this.child.pid, stuckMs) };
  }

  lastActivity(): number {
    return this.active;
  }

  close(mode: CloseMode): Promise<void> {
    if (this.gone) return Promise.resolve();
    if (mode === "now" || mode === "memory") {
      if (this.inflight !== null) this.finish(this.inflight, { kind: "interrupted" });
      this.ending = "now";
      if (mode === "memory") signalGroup(this.child, "SIGKILL");
      else this.signal("SIGTERM");
    } else if (this.ending === null) {
      this.ending = "wait";
      this.child.stdin?.end();
      if (mode !== "idle") this.killLater();
    }
    return this.closed;
  }

  private read(line: string): void {
    this.active = this.now();
    const message = parseLine(line);
    if (message && !this.ready) {
      this.ready = true;
      this.on({ t: "ready" });
    }
    this.tasks.see(message);
    if (!message) {
      if (line.trim() !== "") this.keep(line + "\n");
      return;
    }
    if (message.type === "models") return this.on({ t: "catalog", catalog: { models: message.models, defaultModel: null } });
    if (message.type === "control") return this.answered(message);
    if (message.type === "tasks" && this.push) this.push.moved = true;
    if (message.type === "movable") {
      if (this.push && !this.push.moved) this.moveOn(this.push);
      return;
    }
    if (message.type === "host-request") {
      this.interaction.requested(this.inflight);
      this.child.stdin?.write(JSON.stringify({
        type: "control_response", response: { subtype: "error", request_id: message.id, error: UNSUPPORTED_REQUEST },
      }) + "\n");
      return;
    }
    // Told to the model about the tools that a stopped turn cut off, not said by them.
    if (message.type === "results" && (this.ending === "stop" || this.cut)) return;
    if (message.type === "read" || message.type === "user") {
      if (message.uuid !== null && message.uuid === this.carryOn) return;
      const offer = this.offered.find((o) => o.uuid === message.uuid);
      if (offer) return this.heeded(offer);
      if (message.type === "read" && message.uuid !== this.asked) return;
    }
    if (this.inflight === null && this.ending === null && ((message.type === "system" && this.initialized && !this.offered.length) || (message.type === "assistant" && !message.subagent))) this.own();
    if (message.type === "system") {
      this.initialized = true;
      this.on({ t: "offers", commands: message.commands, skills: message.skills });
    }
    const draft = this.reading.draft;
    const { emits, reading } = translate(message, this.reading, "", this.now());
    this.reading = reading;
    for (const emit of emits) {
      if (emit.t === "progress") this.commands(emit.steps);
      if (emit.t === "started") this.on({ t: "started", turn: emit.turn, at: emit.at });
      else if (emit.t === "progress" && message.type === "assistant" && message.messageId) this.on({ ...emit, messageId: message.messageId });
      else if (emit.t === "progress" || emit.t === "delta") this.on(emit);
      else if (emit.t === "finished") {
        const stopped = (this.ending === "stop" || this.cut) && emit.outcome.kind !== "done";
        this.over();
        const outcome = this.interaction.outcome(emit.turn, stopped ? { kind: "stopped" } : emit.outcome, emit.reply);
        const reply = outcome.kind === "native-required" || (outcome.nativeUnavailable && outcome.kind === "error") ? draft : emit.reply;
        this.on({ t: "finished", turn: emit.turn, outcome, reply, usage: emit.usage, at: emit.at });
        if (this.ending === "stop") this.signal("SIGTERM");
      }
    }
  }

  /** Claude Code took up a message offered to it: the turn in flight reads it, or the next one begins with it. */
  private heeded(offer: { turn: TurnId }): void {
    const { turn } = offer;
    this.offered = this.offered.filter((o) => o !== offer);
    this.push?.turns.delete(turn);
    if (this.push?.turns.size === 0) this.push = null;
    if (this.inflight !== null) return this.on({ t: "steered", turn, target: this.inflight, at: this.now() });
    this.inflight = turn;
    this.reading = { ...this.reading, turn, started: true };
    this.on({ t: "taken", turn, at: this.now() });
  }

  /** A turn Claude Code started itself, when a background task it ran ended. */
  private own(): void {
    const turn = `own:${randomUUID()}`;
    this.inflight = turn;
    this.reading = { ...this.reading, turn, started: true };
    this.on({ t: "own", turn, at: this.now() });
  }

  private exited(code: number | null, signal: NodeJS.Signals | null): void {
    this.gone = true;
    if (this.inflight !== null) this.finish(this.inflight, exitOutcome({ ending: this.ending, reading: this.reading }, code, signal, this.tail, this.now()));
    this.on({ t: "exited" });
  }

  private commands(steps: Step[]): void {
    for (const step of steps) {
      if (step.kind === "tool" && step.name === "Bash" && step.id) this.shells.set(step.id, this.now());
      else if (step.kind === "result" && step.id && this.shells.delete(step.id) && !this.shells.size && this.push?.cut) this.cutAfter(this.push, READ_ON_MS);
    }
  }

  private over(): void {
    this.shells.clear();
    this.inflight = null;
    this.push = null;
    this.cut = false;
  }

  private finish(turn: TurnId, outcome: Outcome): void {
    this.over();
    const resolved = this.interaction.outcome(turn, outcome);
    this.on({ t: "finished", turn, outcome: resolved, reply: resolved.nativeUnavailable ? this.reading.draft : "", usage: null, at: this.now() });
  }

  private keep(text: string): void {
    this.tail = (this.tail + text).slice(-TAIL_LIMIT);
  }

  private signal(signal: NodeJS.Signals): void {
    signalGroup(this.child, signal);
    this.killLater();
  }

  private killLater(): void {
    const timer = setTimeout(() => signalGroup(this.child, "SIGKILL"), END_GRACE_MS);
    this.child.once("exit", () => clearTimeout(timer));
  }
}

function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    child.kill(signal);
  }
}

/** Why a process that ended with a turn in flight ended it. A process that never echoed the turn back refused it, so
 * nothing ran and Claude Code's own words are the error; one that started it and died may have had effects. */
export function exitOutcome(state: { ending: "stop" | "wait" | "now" | null; reading: Pick<Reading, "started"> }, code: number | null, signal: NodeJS.Signals | null, tail: string, now: number): Outcome {
  if (state.ending === "stop") return { kind: "stopped" };
  if (inTerminal(tail)) return { kind: "in-terminal" };
  if (LIMIT.test(tail)) return { kind: "limited", until: limitResetsAt(tail, now) };
  if (!state.reading.started) {
    const words = tail.trim().split("\n").slice(-3).join("\n");
    return { kind: "error", message: words || `Claude Code exited (${signal ?? `code ${code}`}) before it took the turn.` };
  }
  return { kind: "interrupted" };
}
