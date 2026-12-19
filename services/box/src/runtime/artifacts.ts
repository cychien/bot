import { createHash } from "node:crypto";
import { chmodSync, createWriteStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawn, execFile } from "node:child_process";
import { join, dirname } from "node:path";
import { createInterface } from "node:readline";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";
import type { Artifact, Cli } from "./release.ts";

const execute = promisify(execFile);
export const MAIN = "services/box/src/main.ts";
export const REGISTRY = "https://registry.npmjs.org/";

export function packageName(cli: Cli): string {
  return cli === "claude" ? "@anthropic-ai/claude-code-linux-x64" : "@openai/codex";
}

export function packageVersion(cli: Cli, version: string): string {
  return cli === "codex" ? version + "-linux-x64" : version;
}

export function tarball(cli: Cli, version: string): string {
  const name = packageName(cli);
  return REGISTRY + name + "/-/" + name.split("/")[1] + "-" + packageVersion(cli, version) + ".tgz";
}

export async function binaryVersion(file: string): Promise<string | null> {
  const { stdout } = await execute(file, ["--version"], { timeout: 10_000, env: { PATH: process.env.PATH, DISABLE_UPDATES: "1" } });
  return stdout.match(/\b\d+\.\d+\.\d+\b/)?.[0] ?? null;
}

export async function probe(cli: Cli, file: string, version: string, home: string): Promise<void> {
  if (await binaryVersion(file) !== version) throw new Error("Unexpected " + cli + " version");
  const claude = cli === "claude";
  const args = claude ? ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"]
    : ["app-server", "-c", "check_for_update_on_startup=false"];
  const child = spawn(file, args, {
    cwd: home, env: { HOME: home, PATH: process.env.PATH, DISABLE_UPDATES: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
    stdio: ["pipe", "pipe", "ignore"],
  });
  const line = claude ? { type: "control_request", request_id: "probe", request: { subtype: "initialize" } }
    : { id: 1, method: "initialize", params: { clientInfo: { name: "bucky-box", version: "1" }, capabilities: { experimentalApi: true } } };
  child.stdin.on("error", () => {});
  const result = new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", () => reject(new Error(cli + " did not initialize")));
    createInterface({ input: child.stdout }).on("line", (text) => {
      try {
        const msg = JSON.parse(text);
        if (claude ? msg.type === "control_response" && msg.response?.request_id === "probe" && msg.response.subtype === "success"
          : msg.id === 1 && msg.result?.userAgent) resolve();
      } catch {}
    });
  });
  const timeout = setTimeout(() => child.kill("SIGKILL"), 30_000);
  child.stdin.write(JSON.stringify(line) + "\n");
  try {
    await result;
  } finally {
    clearTimeout(timeout);
    child.kill("SIGKILL");
  }
}

export async function download(response: Response, file: string, digest: string, limit: number): Promise<void> {
  if (!response.ok || !response.body) throw new Error("Download failed: " + response.status);
  const hash = createHash(digest.length === 64 ? "sha256" : "sha512");
  async function* chunks() {
    let size = 0;
    for await (const value of response.body!) {
      size += value.length;
      if (size > limit) throw new Error("Artifact too large");
      hash.update(value);
      yield value;
    }
  }
  await pipeline(chunks(), createWriteStream(file, { flags: "wx", mode: 0o600 }));
  if (hash.digest("hex") !== digest) throw new Error("Artifact checksum mismatch");
}

function unpackBox(archive: string, root: string): void {
  const files = JSON.parse(gunzipSync(readFileSync(archive), { maxOutputLength: 8 << 20 }).toString("utf8"));
  for (const [name, body] of Object.entries(files)) {
    if (!/^services\/(?:chat\/src\/wire\.ts|box\/(?:package\.json|src\/(?:[\w-]+\/)*[\w-]+\.(?:ts|py|sh)))$/.test(name) || typeof body !== "string") throw new Error("Invalid box file");
    const dest = join(root, name);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, body, { flag: "wx", mode: name.endsWith(".sh") ? 0o700 : 0o600 });
  }
}

export async function install(root: string, kind: "box" | Cli, pin: Artifact, fetchArtifact: () => Promise<Response>): Promise<string> {
  const dest = join(root, kind + "-" + pin.digest);
  const path = join(dest, kind === "box" ? MAIN : kind);
  if (existsSync(path)) return path;
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const tmp = mkdtempSync(join(root, ".stage-"));
  const archive = join(tmp, "archive");
  const stage = join(tmp, "files");
  mkdirSync(stage);
  try {
    await download(await fetchArtifact(), archive, pin.digest, kind === "box" ? 2 << 20 : 512 << 20);
    if (kind === "box") {
      unpackBox(archive, stage);
      await execute(process.execPath, ["--input-type=module", "-e", "await import('./" + MAIN + "')"], { cwd: stage, timeout: 15_000, env: { HOME: tmp, PATH: process.env.PATH } });
    } else {
      await execute("tar", ["-xzf", archive, "-C", stage, "--strip-components=1"], { timeout: 120_000, env: { PATH: process.env.PATH } });
      let executable = join(stage, kind);
      if (kind === "codex") {
        const vendor = join(stage, "vendor/x86_64-unknown-linux-musl");
        const bin = ["bin/codex", "codex/codex"].map((p) => join(vendor, p)).find(existsSync);
        if (!bin) throw new Error("Missing codex executable");
        symlinkSync(bin.slice(stage.length + 1), executable);
        executable = bin;
      }
      if (!lstatSync(executable).isFile()) throw new Error("Missing " + kind + " binary");
      chmodSync(executable, 0o755);
      await probe(kind, join(stage, kind), pin.version, tmp);
    }
    renameSync(stage, dest);
    return path;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
