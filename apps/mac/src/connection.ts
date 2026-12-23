import { type ChildProcess, spawn } from "node:child_process";
import { createInterface } from "node:readline";

const AGAIN_MS = 5_000;

export interface State {
  up: boolean;
  /** A phone's hotspot, or a connection the owner keeps low on data. */
  metered: boolean;
  /** Another value is another network. */
  by: string;
}

/** What this Mac's internet connection is like, from a small program of macOS's own words (native/connection.swift).
 * Until that says something there is none, so nothing is ever lent over a connection that may be a phone's. */
export class Connection {
  state: State = { up: false, metered: false, by: "" };
  private readonly helper: string;
  private readonly changed: () => void;
  private child: ChildProcess | null = null;
  private again: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(helper: string, changed: () => void) {
    this.helper = helper;
    this.changed = changed;
  }

  start(): void {
    const child = spawn(this.helper, { stdio: ["pipe", "pipe", "ignore"] });
    this.child = child;
    child.stdin.on("error", () => {});
    child.on("error", () => {});
    createInterface(child.stdout).on("line", (line) => this.heard(JSON.parse(line) as State));
    child.on("close", () => {
      this.heard({ up: false, metered: false, by: "" });
      if (!this.stopped) this.again = setTimeout(() => this.start(), AGAIN_MS);
    });
  }

  stop(): void {
    this.stopped = true;
    if (this.again) clearTimeout(this.again);
    this.child?.kill();
  }

  private heard(state: State): void {
    const { up, metered, by } = this.state;
    if (up === state.up && metered === state.metered && by === state.by) return;
    this.state = state;
    this.changed();
  }
}
