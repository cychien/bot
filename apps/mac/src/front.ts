import { type ChildProcess, spawn } from "node:child_process";
import { createInterface } from "node:readline";

/** Keeps the bots' Chromes from getting in front of what the owner is at (native/front.swift). */
export class Front {
  /** The process that is in front, as far as is known. */
  shown: number | null = null;
  private readonly helper: string;
  private child: ChildProcess | null = null;

  constructor(helper: string) {
    this.helper = helper;
  }

  start(): void {
    if (this.child) return;
    const child = spawn(this.helper, { stdio: ["pipe", "pipe", "ignore"] });
    this.child = child;
    child.stdin.on("error", () => {});
    child.on("error", () => {});
    createInterface(child.stdout).on("line", (pid) => (this.shown = Number(pid)));
  }

  stop(): void {
    this.child?.kill();
    this.child = null;
    this.shown = null;
  }

  /** Every process that is to stay behind until the owner wants it. */
  behind(pids: number[]): void {
    this.tell("bots", ...pids);
  }

  show(pid: number): void {
    this.tell("show", pid);
  }

  private tell(...words: (string | number)[]): void {
    this.child?.stdin!.write(`${words.join(" ")}\n`);
  }
}
