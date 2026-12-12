// `skit preview ...` (node services/box/src/main.ts preview ...): argv in, one JSON line out (wire.ts), a person's
// reading on stderr.
//
//   preview up <repo-dir> <pr> --head <sha> [--target <name>] [--tree <dir>]
//   preview down <repo-dir> <pr>
//   preview status [--json]
//   preview sweep <repo-dir> --keep <pr>[,<pr>...]      takes down every preview of the repository not kept
import { resolve } from "node:path";
import type { Writable } from "node:stream";
import { HEAD, TARGET } from "./names.ts";
import { connect, Unavailable, type PreviewRuntime } from "./runtime.ts";
import { EXIT, type ShootRequest, type StatusOk } from "./wire.ts";

export const USAGE = "usage: preview up <repo-dir> <pr> --head <sha> [--target <name>] [--tree <dir>] | shoot <repo-dir> <pr> --head <sha> [--tree <dir>] < request.json | down <repo-dir> <pr> | status [--json] | sweep <repo-dir> --keep <pr>,...";

export type Command =
  | { name: "up"; repoDir: string; pr: number; head: string; target: string | null; tree: string | null }
  | { name: "down"; repoDir: string; pr: number }
  | { name: "status"; json: boolean }
  | { name: "sweep"; repoDir: string; keep: number[] }
  | { name: "shoot"; repoDir: string; pr: number; head: string; tree: string | null };

export class UsageError extends Error {}

const PR = /^[1-9][0-9]{0,9}$/;

export function parseArgs(argv: readonly string[]): Command {
  const [name, ...rest] = argv;
  const positional: string[] = [];
  const flags = new Map<string, string | true>();
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (arg === "--json") flags.set(arg, true);
    else if (arg.startsWith("--")) {
      const value = rest[++i];
      if (value === undefined) throw new UsageError(`${arg} needs a value`);
      flags.set(arg, value);
    } else positional.push(arg);
  }
  const allow = (...known: string[]) => {
    const unknown = [...flags.keys()].find((flag) => !known.includes(flag));
    if (unknown) throw new UsageError(`${name} does not take ${unknown}`);
  };
  const count = (n: number) => {
    if (positional.length !== n) throw new UsageError(`${name} takes ${n} argument${n === 1 ? "" : "s"}`);
  };
  const pr = (text: string) => {
    if (!PR.test(text)) throw new UsageError(`${text} is not a pull request number`);
    return Number(text);
  };
  const value = (flag: string) => {
    const found = flags.get(flag);
    return typeof found === "string" ? found : null;
  };
  switch (name) {
    case "up": {
      allow("--head", "--target", "--tree");
      count(2);
      const head = value("--head");
      if (head === null || !HEAD.test(head)) throw new UsageError("up needs --head with a 40-character commit id");
      const target = value("--target");
      if (target !== null && !TARGET.test(target)) throw new UsageError(`${target} is not a target name`);
      const tree = value("--tree");
      return { name, repoDir: resolve(positional[0]!), pr: pr(positional[1]!), head, target, tree: tree === null ? null : resolve(tree) };
    }
    case "down":
      allow();
      count(2);
      return { name, repoDir: resolve(positional[0]!), pr: pr(positional[1]!) };
    case "status":
      allow("--json");
      count(0);
      return { name, json: flags.has("--json") };
    case "shoot": {
      allow("--head", "--tree");
      count(2);
      const head = value("--head");
      if (head === null || !HEAD.test(head)) throw new UsageError("shoot needs --head with a 40-character commit id");
      const tree = value("--tree");
      return { name, repoDir: resolve(positional[0]!), pr: pr(positional[1]!), head, tree: tree === null ? null : resolve(tree) };
    }
    case "sweep": {
      allow("--keep");
      count(1);
      const keep = value("--keep");
      if (keep === null) throw new UsageError("sweep needs --keep, the open pull requests (\"\" keeps none)");
      return { name, repoDir: resolve(positional[0]!), keep: keep === "" ? [] : keep.split(",").map(pr) };
    }
    default:
      throw new UsageError(name === undefined ? "no command" : `unknown command ${name}`);
  }
}

export interface Io {
  stdout: Writable;
  stderr: Writable;
  /** The whole of stdin: `shoot` reads its request there. */
  stdin?: () => Promise<string>;
}

const SHOT_PATH = /^\/[^\s]*$/;
const MAX_SHOTS = 20;

/** `shoot`'s request, strictly: land's codec already checked it, and nothing else may widen what the browser opens. */
export function parseShootRequest(text: string): ShootRequest {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new UsageError("shoot reads a JSON request on stdin");
  }
  const r = raw as Record<string, unknown>;
  if (!r || typeof r !== "object" || Array.isArray(r) || Object.keys(r).some((k) => k !== "session" && k !== "shots")) {
    throw new UsageError('the shoot request is {"session": "reviewer" | "signed-out", "shots": [...]}');
  }
  if (r.session !== "reviewer" && r.session !== "signed-out") throw new UsageError('session must be "reviewer" or "signed-out"');
  if (!Array.isArray(r.shots) || r.shots.length > MAX_SHOTS) throw new UsageError(`shots must be a list of at most ${MAX_SHOTS}`);
  const shots = r.shots.map((s: Record<string, unknown>) => {
    if (!s || typeof s !== "object" || Object.keys(s).some((k) => !["target", "path", "selector"].includes(k))) throw new UsageError("a shot is {target, path, selector}");
    if (s.target !== null && !(typeof s.target === "string" && TARGET.test(s.target))) throw new UsageError("a shot's target must be a target name or null");
    if (typeof s.path !== "string" || !SHOT_PATH.test(s.path)) throw new UsageError("a shot's path must start with /");
    if (s.selector !== null && typeof s.selector !== "string") throw new UsageError("a shot's selector must be a string or null");
    return { target: s.target as string | null, path: s.path, selector: s.selector as string | null };
  });
  return { session: r.session, shots };
}

export async function previewMain(argv: readonly string[], io: Io, open: () => PreviewRuntime = connect): Promise<number> {
  let command: Command;
  try {
    command = parseArgs(argv);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    io.stderr.write(`${error.message}\n${USAGE}\n`);
    return EXIT.usage;
  }
  let runtime: PreviewRuntime;
  try {
    runtime = open();
  } catch (error) {
    if (!(error instanceof Unavailable)) throw error;
    io.stdout.write(`${JSON.stringify({ unavailable: error.message })}\n`);
    return EXIT.unavailable;
  }
  const print = (answer: unknown) => io.stdout.write(`${JSON.stringify(answer)}\n`);
  switch (command.name) {
    case "up": {
      const source = command.tree === null ? { kind: "commit" as const, repoDir: command.repoDir, head: command.head } : { kind: "tree" as const, dir: command.tree, head: command.head };
      const answer = await runtime.up({ repoDir: command.repoDir, source, pr: command.pr, only: command.target });
      print(answer);
      if ("failed" in answer) {
        io.stderr.write(`${answer.failed.stage}${answer.failed.target ? ` (${answer.failed.target})` : ""}: ${answer.failed.summary}\n${answer.failed.log.join("\n")}\n`);
        return EXIT.failed;
      }
      return EXIT.ok;
    }
    case "down":
      print(await runtime.down(command.repoDir, command.pr));
      return EXIT.ok;
    case "shoot": {
      let request: ShootRequest;
      try {
        request = parseShootRequest(io.stdin ? await io.stdin() : "");
      } catch (error) {
        if (!(error instanceof UsageError)) throw error;
        io.stderr.write(`${error.message}\n${USAGE}\n`);
        return EXIT.usage;
      }
      const source = command.tree === null ? { kind: "commit" as const, repoDir: command.repoDir, head: command.head } : { kind: "tree" as const, dir: command.tree, head: command.head };
      const answer = await runtime.shoot(command.repoDir, source, command.pr, request);
      print(answer);
      if ("failed" in answer) {
        io.stderr.write(`${answer.failed.stage}: ${answer.failed.summary}\n${answer.failed.log.join("\n")}\n`);
        return EXIT.failed;
      }
      for (const failure of answer.failures) io.stderr.write(`${failure}\n`);
      return EXIT.ok;
    }
    case "sweep":
      print(await runtime.sweep(command.repoDir, new Set(command.keep)));
      return EXIT.ok;
    case "status": {
      const answer = await runtime.status();
      if (command.json) print(answer);
      else io.stdout.write(statusTable(answer));
      return EXIT.ok;
    }
  }
}

export function statusTable(status: StatusOk): string {
  if (status.previews.length === 0) return `No previews on ${status.sprite}.\n`;
  const rows = status.previews.map((p) => [p.service, p.repo ?? "?", `#${p.pr}`, p.head?.slice(0, 12) ?? "-", p.ready ? "ready" : "down", p.public ? "public" : "private", p.url]);
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map((r) => r[i]!.length)));
  return rows.map((r) => r.map((cell, i) => cell.padEnd(widths[i]!)).join("  ").trimEnd()).join("\n") + "\n";
}
