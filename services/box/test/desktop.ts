import { mkdirSync } from "node:fs";
import type { Opened, Page, Tab } from "../src/desktop/chrome.ts";
import { type System, VERSION } from "../src/desktop/desktop.ts";
import type { Encoder } from "../src/desktop/video.ts";

/** A machine whose programs only say that they ran. */
export class FakeSystem implements System {
  readonly tmp: string;
  /** Endlessly recent: up to date, whatever the clock says. */
  installedAt: number | null = Infinity;
  version = VERSION;
  did: string[][] = [];
  ended: number[] = [];
  environment: Record<string, string> = {};
  /** What every page that is opened shows. */
  page: Page | null = null;
  fails: (args: string[]) => boolean = () => false;
  /** Holds what is typed until it resolves. */
  typing: Promise<void> = Promise.resolve();
  private up = new Set<string | number>();

  constructor(tmp: string) {
    this.tmp = tmp;
    if (tmp) mkdirSync(tmp, { recursive: true });
  }

  launched(): string[] {
    return this.did.map(([program, ...args]) => (program === "dbus-run-session" ? args[args.indexOf("--") + 1]! : program!)).filter((program) => ["Xvnc", "openbox", "tint2", "google-chrome-stable"].includes(program));
  }

  installed(): { at: number; version: string } | null {
    return this.installedAt === null ? null : { at: this.installedAt, version: this.version };
  }

  async run(program: string, args: string[]): Promise<void> {
    const [name, rest] = program === "sudo" ? [args[1]!, args.slice(2)] : program === "nice" ? [args[2]!, args.slice(3)] : [program, args];
    this.did.push([name, ...rest]);
    if (this.fails(args)) throw new Error(`${name} failed`);
    if (name === "sh") [this.installedAt, this.version] = [Infinity, VERSION];
  }

  async lend(text: string, _env: Record<string, string>, paste: () => Promise<void>): Promise<void> {
    this.did.push(["lend", text]);
    await paste();
    await this.typing;
  }

  encoder: Encoder | null = null;
  encode(): Encoder | null {
    return this.encoder;
  }

  launch(program: string, args: string[], { env }: { env: Record<string, string> }): void {
    this.did.push([program, ...args]);
    this.environment = env;
    if (program === "Xvnc") this.up.add(args[args.indexOf("-rfbunixpath") + 1]!);
    if (program === "google-chrome-stable") this.up.add(9222);
  }

  async answers(at: string | number): Promise<boolean> {
    return this.up.has(at);
  }

  async tabs(): Promise<Tab[]> {
    return [];
  }

  async opened(): Promise<Opened> {
    return { id: this.page && "tab", page: this.page };
  }

  async tidy(): Promise<void> {
    this.did.push(["tidy"]);
  }

  async end(pid: number): Promise<void> {
    this.ended.push(pid);
  }
}
