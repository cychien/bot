// A harness: a coding agent the box runs a conversation on. Each one implements this once; the supervisor, the lease,
// and the Desk's wire are written against it and never name one.
//
// What every adapter keeps, proved for each by test/harness-contract.test.ts against a fake binary:
//   1. After `send(turn)`, exactly one `finished` for that turn, whatever happens to the process: a crash is
//      `interrupted`, a Stop `stopped`, a refused sign-in `error` with the harness's own words.
//   2. `background().working` stays true while work it started outlives its turn, so the session is not reaped under it.
//   3. One writer: a session another process holds finishes its turn `in-terminal`.
//   4. Nothing emitted carries a credential: steps are built from named fields, never a forwarded raw line.
//   5. A text step, a delta and a reply are the agent's own words to its owner. An agent it started is work: its tool
//      calls are steps, its words are not. A command of the harness's own replies with what it told the owner.
//   6. Work of a kind the adapter does not know is still a step, under the harness's own name for it. So is a
//      compaction of the conversation.
//   7. What a stopped turn had written stays in the session: the owner still sees it, so the next message may build on it.
//   8. A message is `steered` once the agent read it, never sooner, and it runs once. After a Stop none runs.
import type { UserBlock } from "../attachments.ts";
import type { Emit } from "../claude.ts";
import type { BackfillMessage, HarnessId, ModelChoice, ModelOption, Outcome, SessionRef, Step, TurnId, TurnUsage } from "../../../chat/src/wire.ts";
import type { MachineAuth } from "../machineauth.ts";
import type { OwnerChannel } from "../owner.ts";

export function sessionEnv(env: NodeJS.ProcessEnv, session: SessionRef): NodeJS.ProcessEnv {
  return { ...env, BUCKY_SESSION: session.id, ...(session.timezone && { TZ: session.timezone }) };
}

export interface Catalog {
  models: ModelOption[];
  defaultModel: string | null;
}

export interface OpenSpec {
  session: SessionRef;
  /** Resume the session this machine ran before, rather than start it. */
  resume: boolean;
  /** The harness's own id for the session, from the journal, where it names its sessions itself (a Codex thread). */
  native: string | null;
  choice: ModelChoice;
  owner: OwnerChannel | null;
  machine: MachineAuth | null;
}

export interface TurnInput {
  turn: TurnId;
  content: string | UserBlock[];
  choice: ModelChoice | null;
}

/** How long a harness has to end a stopped turn itself before its process is ended under it. */
export const STOP_GRACE_MS = 2_000;

export const UNSUPPORTED_REQUEST = "Chat cannot handle this interaction. Continue another authorized way if possible. If user input is needed, ask in chat. Do not assume approval or repeat side effects.";

export class NativeInteraction {
  private turn: TurnId | null = null;

  requested(turn: TurnId | null): void {
    if (turn !== null) this.turn = turn;
  }

  outcome(turn: TurnId, outcome: Outcome, reply = ""): Outcome {
    if (this.turn !== turn) return outcome;
    this.turn = null;
    if (outcome.kind === "done" && !reply.trim()) return { kind: "native-required" };
    if (outcome.kind === "done" || outcome.kind === "error" || outcome.kind === "interrupted") return { ...outcome, nativeUnavailable: true };
    return outcome;
  }
}

export type HarnessEvent =
  /** It started: the next turn no longer waits for that. */
  | { t: "ready" }
  /** The harness named a new session itself; the supervisor journals it so the session resumes. */
  | { t: "native"; id: string }
  | { t: "started"; turn: TurnId; at: number }
  | { t: "steered"; turn: TurnId; target: TurnId; at: number }
  /** A message offered to a turn that ended before it was read: the harness runs it as the next turn, by itself. */
  | { t: "taken"; turn: TurnId; at: number }
  /** The harness began a turn by itself, after background work ended, with none of the owner's open. */
  | { t: "own"; turn: TurnId; at: number }
  | { t: "progress"; turn: TurnId; steps: Step[]; messageId?: string }
  | Extract<Emit, { t: "ask" }>
  /** The reply being written, whole so far. */
  | { t: "delta"; turn: TurnId; text: string }
  | { t: "finished"; turn: TurnId; outcome: Outcome; reply: string; usage: TurnUsage | null; at: number }
  /** The slash commands and skills the session offers. */
  | { t: "offers"; commands: string[]; skills: string[] }
  /** The models it offers under the machine's sign-in. */
  | { t: "catalog"; catalog: Catalog }
  /** The process ended; a turn in flight was finished first (rule 1). */
  | { t: "exited" };

export interface Background {
  /** Work the harness started still runs, whatever its progress: the session is never reaped under it. */
  working: boolean;
  /** That work made progress within `stuckMs`: the machine stays awake for it. */
  holds: boolean;
}

export type CloseMode = "wait" | "now" | "idle" | "memory";

/** One session's live process on one harness. */
export interface HarnessSession {
  readonly harness: HarnessId;
  /** The harness's own id for the conversation, null until it says it. One not begun yet has it before it can be resumed,
   * which is what the `native` event tells. */
  readonly native: string | null;
  readonly pid: number | undefined;
  readonly closing?: boolean;
  /** Start a turn. One at a time: the supervisor sends the next after `finished`. */
  send(turn: TurnInput): void;
  /** What the session runs on: from the next step of the turn in flight where the harness can, else from the next turn. */
  choose?(choice: ModelChoice): void;
  /** Offer a message to the turn in flight, which reads all it was offered between two of its steps. `steered` says that
   * it read one and `taken` that one became the next turn; with neither, the harness did not take it and it is sent again
   * as a turn. */
  steer?(turn: TurnInput): void;
  /** Have the offered messages read now rather than after the running step: within the turn in flight where the harness
   * can, else that turn finishes `stopped` and they are the next one, together, told to go on with its work. False when
   * it holds none of them. */
  steerNow?(turns: TurnId[]): boolean;
  /** Stop the turn in flight (the owner's Stop); it finishes `stopped` and the session stays resumable. */
  interrupt(): void;
  background(stuckMs: number): Background;
  /** When it last said anything, for the reap. */
  lastActivity(): number;
  /** `memory` cannot wait for workers that ignore SIGTERM. Both it and `now` interrupt the current turn. */
  close(mode: CloseMode): Promise<void>;
}

export interface Harness {
  readonly id: HarnessId;
  /** Its models under the machine's sign-in, asked with no conversation open, where that is cheap; null where the
   * harness says them only from a session's process (Claude Code, at its first start). */
  catalog(machine: MachineAuth | null): Promise<Catalog | null>;
  /** Open (start or resume) a session's process. Throws `AuthError` when the machine cannot sign it in; everything
   * after the open arrives at `on`. */
  open(spec: OpenSpec, on: (event: HarnessEvent) => void): HarnessSession;
  /** The harness's own TUI on the native session `native`, for the owner's terminal. Throws `AuthError` like `open`. */
  terminal(spec: TerminalOpen): TerminalSpec;
  /** What the native session's transcript holds, oldest first. */
  transcript(native: string): BackfillMessage[];
  /** The file the native session's transcript is written to; null when there is none. */
  transcriptFile(native: string): string | null;
  /** The model whole transcript lines name last, by the owner's `/model` or a reply run on it; null when none does. */
  modelIn(text: string): string | null;
  /** The files its CLI goes through a piece at a time, such as its databases, for the box to read ahead (readahead.ts). */
  reads(): Promise<string[]>;
}

export interface TerminalOpen {
  session: SessionRef;
  native: string | null;
  /** The model the conversation runs on in the chat. */
  choice: ModelChoice;
  owner: OwnerChannel | null;
  machine: MachineAuth | null;
}

export interface TerminalSpec {
  argv: string[];
  env: Record<string, string>;
  cwd: string;
}
