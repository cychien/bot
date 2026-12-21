// The owner's library: the global AGENTS.md and the skills every machine installs from LIBRARY_REPO, read and edited
// from the chat client. A read uses the App's cached read token. A save needs a fresh user-verified passkey assertion
// bound to the exact change, then commits it to LIBRARY_BRANCH with a contents-write token minted for that one save and
// never handed out: the repository's scripts and hooks run on every machine, so a session alone must not change them.
import type { LibraryChange, LibraryFile, LibraryRefusal, LibrarySaved, LibraryTree } from "./contract";
import type { Env } from "./env";
import { GitHubFailure, aim, landJwt, expect, github, installation, installationToken, mint, repoName, type RepoName } from "./github";

export const INSTRUCTIONS_PATH = "global/AGENTS.md";
export const LIBRARY_LIMITS = { files: 50, deletes: 500, fileBytes: 512 * 1024, totalBytes: 1024 * 1024, pathChars: 300 };
const SEGMENT = /^[A-Za-z0-9._-]{1,100}$/;
const SHA = /^[0-9a-f]{40}$/;
const DEFAULT_REPO = "cychien/bot";

export class LibraryError extends Error {
  constructor(
    message: string,
    readonly conflict = false,
  ) {
    super(message);
  }
}

/** Whether the library may hold `path`: the global AGENTS.md, or a file inside one skill's folder. */
export function libraryPath(path: unknown): path is string {
  if (typeof path !== "string" || path.length > LIBRARY_LIMITS.pathChars) return false;
  if (path === INSTRUCTIONS_PATH) return true;
  const parts = path.split("/");
  return (
    parts.length >= 4 &&
    parts[0] === "skills" &&
    parts.every((part) => SEGMENT.test(part) && part !== "." && part !== ".." && part !== ".git" && part !== "__pycache__") &&
    !path.endsWith(".pyc")
  );
}

/** The change as the client sent it, or why it is not one the library takes. */
export function parseChange(body: unknown): LibraryChange | string {
  if (!body || typeof body !== "object") return "A change is {base, writes, deletes}.";
  const { base, writes, deletes } = body as Record<string, unknown>;
  if (typeof base !== "string" || !SHA.test(base)) return "base must be the commit the edit started from.";
  if (!Array.isArray(writes) || !Array.isArray(deletes)) return "writes and deletes must be lists.";
  if (writes.length > LIBRARY_LIMITS.files) return `One save writes at most ${LIBRARY_LIMITS.files} files.`;
  if (deletes.length > LIBRARY_LIMITS.deletes) return `One save deletes at most ${LIBRARY_LIMITS.deletes} files.`;
  if (!writes.length && !deletes.length) return "The change is empty.";
  const seen = new Set<string>();
  let total = 0;
  const parsedWrites: LibraryChange["writes"] = [];
  for (const write of writes) {
    const { path, text } = (write ?? {}) as Record<string, unknown>;
    if (!libraryPath(path)) return `${String(path)} is not a library file: only ${INSTRUCTIONS_PATH} and files inside skills/<bundle>/<skill>/.`;
    if (typeof text !== "string") return `${path} has no text.`;
    const bytes = new TextEncoder().encode(text).length;
    if (bytes > LIBRARY_LIMITS.fileBytes) return `${path} is over 512 KB.`;
    total += bytes;
    if (seen.has(path)) return `${path} is named twice.`;
    seen.add(path);
    parsedWrites.push({ path, text });
  }
  if (total > LIBRARY_LIMITS.totalBytes) return "One save writes at most 1 MB.";
  for (const path of deletes) {
    if (!libraryPath(path)) return `${String(path)} is not a library file.`;
    if (path === INSTRUCTIONS_PATH) return "The global AGENTS.md can be emptied but not deleted.";
    if (seen.has(path)) return `${path} is named twice.`;
    seen.add(path);
  }
  return { base, writes: parsedWrites, deletes: [...(deletes as string[])] };
}

/** The SHA-256 a save's passkey challenge is bound to, over the change in a canonical order. */
export async function changeDigest(change: LibraryChange): Promise<string> {
  const canonical = JSON.stringify({
    base: change.base,
    writes: [...change.writes].sort((a, b) => a.path.localeCompare(b.path)).map((w) => [w.path, w.text]),
    deletes: [...change.deletes].sort(),
  });
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function repoOf(env: Env): RepoName {
  const repo = repoName(env.LIBRARY_REPO || DEFAULT_REPO);
  if (!repo) throw new LibraryError(`LIBRARY_REPO ${env.LIBRARY_REPO} is not owner/name.`);
  return repo;
}

const branchOf = (env: Env) => env.LIBRARY_BRANCH || "main";

async function readToken(env: Env, repo: RepoName): Promise<string> {
  const read = await installationToken(env, { repo, access: "read" }, Date.now());
  if ("error" in read) throw new LibraryError(read.message);
  return read.token;
}

type TreeEntry = { path: string; mode: string; type: string; sha: string; size?: number };

async function head(repo: RepoName, branch: string, token: string): Promise<string> {
  const ref = await expect<{ object: { sha: string } }>(
    await github(`/repos/${repo.owner}/${repo.name}/git/ref/heads/${encodeURIComponent(branch)}`, token),
    "branch",
  );
  return ref.object.sha;
}

async function treeOf(repo: RepoName, commit: string, token: string): Promise<Map<string, TreeEntry>> {
  const tree = await expect<{ tree: TreeEntry[]; truncated: boolean }>(
    await github(`/repos/${repo.owner}/${repo.name}/git/trees/${commit}?recursive=1`, token),
    "tree",
  );
  if (tree.truncated) throw new LibraryError("The repository's tree is too large for GitHub to list at once.");
  return new Map(tree.tree.filter((e) => e.type === "blob" && libraryPath(e.path)).map((e) => [e.path, e]));
}

async function guarded<T>(run: () => Promise<T>): Promise<T | LibraryRefusal> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof LibraryError) return error.conflict ? { error: error.message, conflict: true } : { error: error.message };
    if (error instanceof GitHubFailure) return { error: error.message };
    throw error;
  }
}

/** Every library file at the branch's head. */
export function libraryTree(env: Env): Promise<LibraryTree | LibraryRefusal> {
  return guarded(async () => {
    aim(env);
    const repo = repoOf(env);
    const token = await readToken(env, repo);
    const commit = await head(repo, branchOf(env), token);
    const files = [...(await treeOf(repo, commit, token)).values()].map((e) => ({ path: e.path, sha: e.sha, size: e.size ?? 0 }));
    return { commit, repo: `${repo.owner}/${repo.name}`, files };
  });
}

/** One file's text by its blob sha; `text` is null for a file that is not UTF-8. */
export function libraryFile(env: Env, path: string, sha: string): Promise<LibraryFile | LibraryRefusal> {
  return guarded(async () => {
    if (!libraryPath(path) || !SHA.test(sha)) throw new LibraryError("That is not a library file.");
    aim(env);
    const repo = repoOf(env);
    const blob = await expect<{ content: string; encoding: string }>(
      await github(`/repos/${repo.owner}/${repo.name}/git/blobs/${sha}`, await readToken(env, repo)),
      "file",
    );
    const bytes = Uint8Array.from(atob(blob.content.replace(/\s+/g, "")), (c) => c.charCodeAt(0));
    let text: string | null;
    try {
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
    } catch {
      text = null;
    }
    return { path, sha, text };
  });
}

/** The commit message: what the save did to each unit it touched, the AGENTS.md or a skill as bundle/name. */
export function commitMessage(change: LibraryChange, existing: Set<string>, device: string): string {
  const unit = (path: string) => (path === INSTRUCTIONS_PATH ? "AGENTS.md" : path.split("/").slice(1, 3).join("/"));
  const written = change.writes.map((w) => w.path);
  const touched = [...new Set([...written, ...change.deletes].map(unit))];
  const parts = touched.map((u) => {
    const had = [...existing].some((p) => unit(p) === u);
    const after = [...existing].some((p) => unit(p) === u && !change.deletes.includes(p)) || written.some((p) => unit(p) === u);
    return `${!had ? "add" : after ? "edit" : "delete"} ${u}`;
  });
  return `library: ${parts.join(", ")}\n\nSaved from the chat client on ${device}.`;
}

/** Commits `change` on the branch. When the branch moved past `change.base`, the save goes on top of the new head only if
 * no file it touches changed since: otherwise it is a conflict and nothing is written. */
export function commitChange(env: Env, change: LibraryChange, device: string): Promise<LibrarySaved | LibraryRefusal> {
  return guarded(async () => {
    aim(env);
    const repo = repoOf(env);
    const branch = branchOf(env);
    const read = await readToken(env, repo);
    const jwt = await landJwt(env, Date.now());
    const found = await installation(repo, jwt);
    if (!found) throw new LibraryError(`The land App is not installed on ${repo.owner}/${repo.name}.`);
    const write = (await mint(found.id, repo, "library", jwt)).token;
    for (let attempt = 0; ; attempt += 1) {
      const tip = await head(repo, branch, read);
      const current = await treeOf(repo, tip, read);
      if (tip !== change.base) {
        const then = await treeOf(repo, change.base, read);
        const moved = [...change.writes.map((w) => w.path), ...change.deletes].filter((p) => then.get(p)?.sha !== current.get(p)?.sha);
        if (moved.length) throw new LibraryError(`${moved[0]} changed since you opened it. Reload it, then make your edit again.`, true);
      }
      const missing = change.deletes.filter((p) => !current.has(p));
      const entries = [
        ...change.writes.map((w) => ({ path: w.path, mode: current.get(w.path)?.mode ?? "100644", type: "blob", content: w.text })),
        ...change.deletes.filter((p) => current.has(p)).map((p) => ({ path: p, mode: current.get(p)!.mode, type: "blob", sha: null })),
      ];
      if (!entries.length) throw new LibraryError(`${missing[0]} is already gone.`, true);
      const base = `/repos/${repo.owner}/${repo.name}/git`;
      const parent = await expect<{ tree: { sha: string } }>(await github(`${base}/commits/${tip}`, read), "commit");
      const tree = await expect<{ sha: string }>(
        await github(`${base}/trees`, write, { method: "POST", body: { base_tree: parent.tree.sha, tree: entries } }),
        "tree",
      );
      const commit = await expect<{ sha: string }>(
        await github(`${base}/commits`, write, {
          method: "POST",
          body: { message: commitMessage(change, new Set(current.keys()), device), tree: tree.sha, parents: [tip] },
        }),
        "commit",
      );
      const moved = await github(`${base}/refs/heads/${encodeURIComponent(branch)}`, write, { method: "PATCH", body: { sha: commit.sha, force: false } });
      if (moved.status === 422 && attempt === 0) continue;
      await expect(moved, "branch update");
      return { commit: commit.sha };
    }
  });
}

export const SAVE_PURPOSE = "library-save";
