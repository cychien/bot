import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { CONTRACT_PATH, landingPath, pagePath, parseApp, readApp, type TreeSource } from "../../../services/box/src/preview/app.ts";
import { connect, entryUrl, type PreviewRuntime } from "../../../services/box/src/preview/runtime.ts";
import { linkedGitDir } from "../../../services/box/src/worktrees/record.ts";

export function spritePreview() {
  if (!existsSync("/srv/preview")) {
    execFileSync("python3", [join(import.meta.dirname, "machine_previews.py")], { timeout: 600_000, stdio: ["ignore", "ignore", "pipe"] });
  }
  return connect();
}

export function previewApp(source: Extract<TreeSource, { kind: "commit" }>, fallback?: string) {
  const git = (...args: string[]) => execFileSync("git", ["-C", source.repoDir, ...args], { encoding: "utf8" });
  const files = new Set(git("ls-tree", "-z", "--name-only", source.head, "--", CONTRACT_PATH, "package.json", "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb").split("\0"));
  if (files.has(CONTRACT_PATH)) return readApp(source);
  if (fallback) return parseApp(readFileSync(fallback, "utf8"));
  if (files.has("package.json")) {
    const pkg = JSON.parse(git("show", source.head + ":package.json"));
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    const npm = !["pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb"].some(file => files.has(file));
    if (npm && !pkg.workspaces && typeof pkg.scripts?.build === "string") {
      const serve = deps.next ? 'node_modules/.bin/next start -H 127.0.0.1 -p "$PORT"'
        : deps.astro ? 'node_modules/.bin/astro preview --host 127.0.0.1 --port "$PORT"'
        : deps.vite ? '__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS="${PREVIEW_ORIGIN#https://}" node_modules/.bin/vite preview --host 127.0.0.1 --port "$PORT" --strictPort'
        : null;
      if (serve) {
        const install = files.has("package-lock.json") ? "npm ci" : "npm install";
        return parseApp(JSON.stringify({ version: 2, targets: [{ name: "web", install, boot: { prepare: "npm run build", serve } }] }));
      }
    }
  }
  throw new Error("Could not detect a preview command. Follow the Coding preview guide and pass a temporary file with --preview-config.");
}

const localOnly = /(^|\/)(?:\.git|\.agents|\.codex|\.claude|\.ssh|\.aws|node_modules|\.env(?:\..*)?|\.dev\.vars(?:\..*)?|\.npmrc|\.netrc|\.pypirc|\.wrangler|[^/]+\.(?:pem|key|p12|pfx|sqlite3?|db))(?:\/|$)/i;

function snapshot(cwd: string, scratch: string) {
  const repoDir = join(scratch, "git");
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  const run = (args: string[], input?: string) => execFileSync("git", args, { cwd, env, input, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  run(["init", "--quiet", "--bare", "--object-format=sha1", repoDir]);
  const isolated = ["--git-dir=" + repoDir, "--work-tree=" + cwd];
  const inside = spawnSync("git", ["rev-parse", "--is-inside-work-tree"], { cwd, env, encoding: "utf8" });
  const list = run([...(inside.stdout.trim() === "true" ? [] : isolated), "ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
  const paths = list.split("\0").filter(file => file && !localOnly.test(file));
  if (!paths.length) throw new Error("Run preview from the app directory with files to share.");
  run([...isolated, "update-index", "--add", "--remove", "-z", "--stdin"], paths.join("\0") + "\0");
  const head = run([...isolated, "write-tree"]).trim();
  const dir = join(scratch, "app");
  run([...isolated, "checkout-index", "--all", "--prefix=" + dir + "/"]);
  return { tree: { kind: "commit" as const, repoDir, head }, dir };
}

interface DraftOptions {
  page?: string;
  target?: string;
  "preview-config"?: string;
  stop?: boolean;
}

/** One link per change: the folder names it where the change has a worktree, and its branch does in a shared checkout. */
function draftKey(folder: string) {
  const git = (...args: string[]) => spawnSync("git", args, { cwd: folder, encoding: "utf8" }).stdout.trim();
  const branch = linkedGitDir(git("rev-parse", "--show-toplevel")) ? "" : git("symbolic-ref", "-q", "HEAD");
  return createHash("sha256").update(folder).update("\0").update(branch).digest("hex").slice(0, 12);
}

async function checkLink(url: string, head: string) {
  const origin = new URL(url).origin;
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt) await delay(attempt * 1000);
    const res = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(10_000) }).catch(() => null);
    if (!res) continue;
    await res.body?.cancel();
    if (res.headers.get("x-preview-revision") !== head || res.status === 503) continue;
    if (res.status === 200) return;
    const location = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && location && new URL(location, url).origin === origin) return;
    throw new Error(`The preview page returned HTTP ${res.status}. Check the requested path and demo session.`);
  }
  throw new Error("The public link did not serve this snapshot. Check Sprite exposure and retry.");
}

export async function preview(folder: string, options: DraftOptions, open: () => Pick<PreviewRuntime, "up" | "stopDraft"> = spritePreview) {
  const repoDir = realpathSync(folder);
  if (repoDir === "/" || repoDir === realpathSync(homedir())) throw new Error("Run preview in the app's folder.");
  const draft = draftKey(repoDir);
  if (options.stop) {
    await open().stopDraft(draft);
    return { stopped: true };
  }
  const scratch = mkdtempSync(join(tmpdir(), "coding-preview-"));
  try {
    const { tree, dir } = snapshot(repoDir, scratch);
    const contract = previewApp(tree, options["preview-config"]);
    const target = options.target ? contract.targets.find(t => t.name === options.target) : contract.targets[0];
    if (!target) throw new Error(`No preview target named ${options.target}.`);
    const path = pagePath(options.page ?? landingPath(target), "--page");
    if (/\s/.test(path)) throw new Error("Encode spaces in --page.");
    const head = createHash("sha256").update(tree.head).update(JSON.stringify(target)).digest("hex").slice(0, 40);
    const source = { kind: "tree" as const, dir, head };
    const page = entryUrl("", target, path, "reviewer");
    const live = await open().up({
      repoDir, source, pr: null, draft, page, only: target.name, contract,
      checkLink: link => checkLink(link, head),
    });
    if ("failed" in live) throw new Error(`Preview failed at ${live.failed.stage}: ${live.failed.summary}`);
    if (live.head !== head || !live.targets[0]?.public) throw new Error("No public preview of the current snapshot.");
    return { url: new URL(page, live.url).href, revision: head, waiting: live.targets[0].waiting };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    page: { type: "string" }, target: { type: "string" }, "preview-config": { type: "string" }, stop: { type: "boolean" },
  } });
  console.log(JSON.stringify(await preview(process.cwd(), values)));
}

if (import.meta.main) main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
