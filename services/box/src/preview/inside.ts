#!/usr/bin/env node
// The jailed side's one entry: jail.sh execs it as `preview` with the spec on fd 3. It imports only node: modules and its
// neighbors in this folder, because the jail sees this folder alone.
import { capture } from "./shoot.ts";
import { spawn, spawnSync } from "node:child_process";
import { closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, symlinkSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { Front } from "./front.ts";
import { SPEC_VERSION, type JailSpec, type JailTask, type ServeSpec } from "./jail.ts";
import { HEAD, parseService, ROOT } from "./names.ts";

export const SPEC_FD = 3;
export const STAGES = ["prepare", "seed", "serve"] as const;
export type Stage = (typeof STAGES)[number];
export const CACHE = `${ROOT}/.cache`;
const EXPORTED = ".preview-exported";

/** What `inspect` reads back: the stage the last start failed at, written beside the trees by `serve`. */
export interface BootStatus {
  revision: string;
  failed: { stage: Stage; code: number } | null;
}

export function appEnv(spec: ServeSpec, base: NodeJS.ProcessEnv): Record<string, string> {
  return {
    ...spec.env,
    PATH: base.PATH ?? "",
    HOME: base.HOME ?? "",
    PORT: String(spec.appPort),
    PREVIEW: "1",
    PREVIEW_REVISION: spec.head,
    PREVIEW_ORIGIN: spec.origin,
  };
}

export function readSpec(fd: number = SPEC_FD): JailSpec {
  const spec = JSON.parse(readFileSync(fd, "utf8")) as JailSpec;
  if (spec.v !== SPEC_VERSION) throw new Error(`spec version ${spec.v}: run \`skit preview up\` again`);
  if (spec.kind === "shoot") {
    if (!HEAD.test(spec.revision)) throw new Error(`${spec.revision} is not a commit id`);
    return spec;
  }
  if (!parseService(spec.service)) throw new Error(`${spec.service} is not a preview service`);
  if ("head" in spec && !HEAD.test(spec.head)) throw new Error(`${spec.head} is not a commit id`);
  return spec;
}

function serviceDir(spec: { service: string }): string {
  return join(ROOT, spec.service);
}

export async function serve(spec: ServeSpec): Promise<number> {
  const dir = serviceDir(spec);
  const log = openSync(join(dir, "boot.log"), "w");
  const status = (failed: BootStatus["failed"]) => writeFileSync(join(dir, "boot.json"), JSON.stringify({ revision: spec.head, failed } satisfies BootStatus));
  status(null);
  if (String(spec.port) !== process.env.PORT) throw new Error(`${spec.service} is registered on port ${process.env.PORT}, its launch spec says ${spec.port}`);
  const front = new Front({ port: spec.port, appPort: spec.appPort, revision: spec.head });
  await front.listen();
  try {
    const cwd = join(dir, spec.head, spec.dir);
    const env = appEnv(spec, process.env);
    for (const stage of ["prepare", "seed"] as const) {
      const command = spec.boot[stage];
      if (command === null) continue;
      writeSync(log, `== ${stage}: ${command}\n`);
      const ran = spawnSync("sh", ["-c", command], { cwd, env, stdio: ["ignore", log, log] });
      if (ran.status !== 0) {
        status({ stage, code: ran.status ?? 1 });
        return ran.status ?? 1;
      }
    }
    writeSync(log, `== serve: ${spec.boot.serve}\n`);
    const app = spawn("sh", ["-c", spec.boot.serve], { cwd, env, stdio: ["ignore", log, log], detached: true });
    const ended = new Promise<number>((resolve) => {
      app.on("exit", (code, signal) => resolve(code ?? (signal ? 0 : 1)));
      app.on("error", () => resolve(1));
    });
    const stop = () => {
      try {
        process.kill(-app.pid!, "SIGTERM");
      } catch {}
    };
    process.on("SIGTERM", stop);
    process.on("SIGINT", stop);
    const code = await ended;
    if (code !== 0) status({ stage: "serve", code });
    return code;
  } finally {
    front.close();
    closeSync(log);
  }
}

/** The tail of a file the preview wrote, opened without following a link or waiting on a FIFO it planted. */
function readOwnFile(path: string, limit = 64 * 1024): string {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return "";
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return "";
    const length = Math.min(stat.size, limit);
    const buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, stat.size - length);
    return buffer.toString("utf8");
  } finally {
    closeSync(fd);
  }
}

export async function runTask(spec: JailTask): Promise<number> {
  if (spec.kind === "shoot") {
    await capture(spec.visits, spec.revision, spec.allowed, (frame) => process.stdout.write(`${JSON.stringify(frame)}\n`));
    return 0;
  }
  const dir = serviceDir(spec);
  switch (spec.kind) {
    case "has":
      return existsSync(join(dir, spec.head, EXPORTED)) ? 0 : 1;
    case "export": {
      const tree = join(dir, spec.head);
      rmSync(tree, { recursive: true, force: true });
      mkdirSync(tree, { recursive: true });
      const untar = spawnSync("tar", ["-x", "-f", "-", "-C", tree, "--no-same-owner", "--no-same-permissions"], { stdio: ["inherit", "inherit", "inherit"] });
      if (untar.status !== 0) return untar.status ?? 1;
      writeFileSync(join(tree, EXPORTED), "");
      return 0;
    }
    case "install": {
      mkdirSync(CACHE, { recursive: true });
      const env = { ...spec.env, PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", PREVIEW: "1", npm_config_cache: CACHE };
      return spawnSync("sh", ["-c", spec.command], { cwd: join(dir, spec.head, spec.dir), env, stdio: ["ignore", "inherit", "inherit"] }).status ?? 1;
    }
    case "switch": {
      const next = join(dir, "current.next");
      rmSync(next, { force: true });
      symlinkSync(spec.head, next);
      renameSync(next, join(dir, "current"));
      for (const entry of readdirSync(dir)) if (HEAD.test(entry) && entry !== spec.head) rmSync(join(dir, entry), { recursive: true, force: true });
      return 0;
    }
    case "inspect": {
      process.stdout.write(`${readOwnFile(join(dir, "boot.json")).trim().split("\n")[0] || "null"}\n`);
      process.stdout.write(readOwnFile(join(dir, "boot.log")).split("\n").slice(-40).join("\n"));
      return 0;
    }
    case "remove":
      rmSync(dir, { recursive: true, force: true });
      return 0;
  }
}

async function main(): Promise<number> {
  const spec = readSpec();
  return spec.kind === "serve" ? serve(spec) : runTask(spec);
}

if (import.meta.main) process.exitCode = await main();
