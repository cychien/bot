// A repository of the bot's, as git tells of it: its shared folder, its worktrees, and its branches here and on its remote.
import { existsSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import type { Git } from "./git.ts";

/** A harness gives a tool about a minute. */
const REMOTE_MS = 20_000;
const CHECKOUT_MS = 5 * 60_000;

/** Why something cannot be done, in words for the agent. */
export class Refusal extends Error {}

export function refuse(why: string): never {
  throw new Refusal(why);
}

export const count = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;

/** The branch checked out where `gitDir` is the git directory, or null. */
export function branchAt(gitDir: string): string | null {
  try {
    return /^ref: refs\/heads\/(.+)$/m.exec(readFileSync(join(gitDir, "HEAD"), "utf8"))?.[1] ?? null;
  } catch {
    return null;
  }
}

/** The files in `dir` that are changed or new and not committed, but for what is in the folders `besides`. The settings of
 * a repository can hide some of them from its status. */
export async function uncommitted(git: Git, dir: string, besides: string[] = []): Promise<string[]> {
  const paths = besides.length ? ["--", ".", ...besides.map((path) => `:(exclude,top,literal)${path}`)] : [];
  const { ok, out, err } = await git(dir, ["status", "--porcelain", "-z", "--no-renames", "--untracked-files=normal", "--ignore-submodules=none", ...paths]);
  if (!ok) throw new Error(err);
  return out.split("\0").filter(Boolean).map((entry) => entry.slice("XY ".length));
}

/** The repositories inside `dir` that git knows of, submodules or added by accident, as paths from it. */
export async function repositoriesIn(git: Git, dir: string): Promise<string[]> {
  const { ok, out, err } = await git(dir, ["ls-files", "--stage", "-z"]);
  if (!ok) throw new Error(err);
  return out.split("\0").filter((entry) => entry.startsWith("160000 ")).map((entry) => entry.slice(entry.indexOf("\t") + 1));
}

/** The GitHub repository a remote's URL names, as owner/name. */
export function slugOf(url: string): string | null {
  return /^(?:(?:https|bucky):\/\/(?:[^@/]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(url.trim())?.[1] ?? null;
}

interface Tree {
  path: string;
  /** Null while no branch is checked out in it. */
  branch: string | null;
}

/** What `git worktree list --porcelain -z` prints, the shared folder first. */
export function treesIn(listed: string): Tree[] {
  return listed.split("\0\0").filter(Boolean).map((entry) => {
    const lines = entry.split("\0");
    const of = (key: string) => lines.find((line) => line.startsWith(`${key} `))?.slice(key.length + 1);
    return { path: of("worktree")!, branch: of("branch")?.replace(/^refs\/heads\//, "") ?? null };
  });
}

export class Repository {
  /** The folder it was cloned into, which every chat shares. */
  readonly main: string;
  readonly trees: Tree[];
  readonly remote: string | null;
  private readonly git: Git;

  private constructor(git: Git, trees: Tree[], remote: string | null) {
    this.git = git;
    this.main = trees[0]!.path;
    this.trees = trees;
    this.remote = remote;
  }

  /** The repository `folder` is in, or null when it is in none. */
  static async at(git: Git, folder: string): Promise<Repository | null> {
    const [listed, remotes] = await Promise.all([git(folder, ["worktree", "list", "--porcelain", "-z"]), git(folder, ["remote"])]);
    const names = remotes.out.split("\n").filter(Boolean);
    // Git goes on listing a worktree whose folder is gone.
    const trees = treesIn(listed.out).filter(({ path }, i) => i === 0 || existsSync(path));
    return listed.ok ? new Repository(git, trees, names.includes("origin") ? "origin" : (names[0] ?? null)) : null;
  }

  private run(...args: string[]) {
    return this.git(this.main, args);
  }

  private overNetwork(...args: string[]) {
    return this.git(this.main, args, { remote: true, timeoutMs: REMOTE_MS });
  }

  /** Writes files into a folder. A partial clone first gets them from the remote. */
  private checkOut(dir: string, ...args: string[]) {
    return this.git(dir, args, { remote: true, timeoutMs: CHECKOUT_MS });
  }

  tracked(branch: string): string {
    return `${this.remote}/${branch}`;
  }

  /** The branch that changes begin from, which the shared folder stays on. */
  async standard(): Promise<string> {
    const current = this.trees[0]!.branch;
    if (this.remote === null) return current ?? refuse(`${this.main} has no branch checked out. Check out its main branch there first.`);
    const named = async () => (await this.run("symbolic-ref", "--quiet", "--short", `refs/remotes/${this.remote}/HEAD`)).out.trim().slice(this.tracked("").length);
    let branch = await named();
    if (!branch) {
      await this.overNetwork("remote", "set-head", this.remote, "--auto");
      branch = await named();
    }
    return branch || current || refuse(`Git does not say which branch of ${this.main} is the main one. Set it with: git remote set-head ${this.remote} BRANCH`);
  }

  async hasLocal(branch: string): Promise<boolean> {
    return (await this.run("show-ref", "--verify", "--quiet", `refs/heads/${branch}`)).ok;
  }

  async hasTracked(branch: string): Promise<boolean> {
    return this.remote !== null && (await this.run("show-ref", "--verify", "--quiet", `refs/remotes/${this.tracked(branch)}`)).ok;
  }

  async isOnRemote(branch: string): Promise<boolean> {
    return this.remote !== null && (await this.overNetwork("ls-remote", this.remote, `refs/heads/${branch}`)).out.trim() !== "";
  }

  /** Brings the newest of a branch from the remote, and says whether that worked. */
  async fetch(branch: string, from = `refs/heads/${branch}`): Promise<boolean> {
    return this.remote !== null && (await this.overNetwork("fetch", "--no-write-fetch-head", this.remote, `+${from}:refs/remotes/${this.tracked(branch)}`)).ok;
  }

  /** Where a change that begins from `base` starts: the remote's copy of a branch, unless this machine has newer work on
   * it. Null when there is no such place. */
  async startOf(base: string): Promise<string | null> {
    const [here, there] = await Promise.all([this.hasLocal(base), this.hasTracked(base)]);
    if (there && (!here || (await this.run("merge-base", "--is-ancestor", `refs/heads/${base}`, `refs/remotes/${this.tracked(base)}`)).ok)) return this.tracked(base);
    return here || (await this.run("rev-parse", "--verify", "--quiet", `${base}^{commit}`)).ok ? base : null;
  }

  /** The commits of `to` that `from` lacks. */
  async commitsPast(from: string, to: string, dir = this.main): Promise<number> {
    return Number((await this.git(dir, ["rev-list", "--count", `${from}..${to}`])).out);
  }

  /** Whether `others` have every commit of `ref`, as `dir` has it. */
  private async isIn(others: string[], ref: string, dir = this.main): Promise<boolean> {
    const own = await this.git(dir, ["rev-list", "--count", ref, "--not", ...others]);
    return own.ok && Number(own.out) === 0;
  }

  /** The main branch, here and on the remote. */
  private async mainRefs(): Promise<string[]> {
    const main = await this.standard().catch(() => null);
    if (main === null) return [];
    const [here, there] = await Promise.all([this.hasLocal(main), this.hasTracked(main)]);
    return [...(here ? [`refs/heads/${main}`] : []), ...(there ? [`refs/remotes/${this.tracked(main)}`] : [])];
  }

  /** Whether the main branch has every commit of `dir`. */
  async isInMain(dir: string): Promise<boolean> {
    return this.isIn(await this.mainRefs(), "HEAD", dir);
  }

  /** Whether the main branch or the remote has every commit of a branch. */
  async isKept(branch: string): Promise<boolean> {
    return this.isIn([...(await this.mainRefs()), "--remotes"], `refs/heads/${branch}`);
  }

  async describe(commit: string): Promise<{ short: string; at: number; subject: string }> {
    const [short = "", at, subject = ""] = (await this.run("log", "-1", "--format=%h%x00%ct%x00%s", commit)).out.trim().split("\0");
    return { short, at: Number(at) * 1000, subject };
  }

  /** The branch of a pull request, or a local copy when that branch is in a fork or gone. */
  async branchOfPull(number: number): Promise<{ branch: string; copy: boolean }> {
    if (this.remote === null) refuse(`${this.main} has no remote, so it has no pull requests.`);
    const ref = `refs/pull/${number}/head`;
    const listed = await this.overNetwork("ls-remote", this.remote, ref, "refs/heads/*");
    if (!listed.ok) refuse(`${this.remote} could not be reached, so pull request #${number} cannot be found. Pass its branch instead if this machine has it.`);
    const refs = listed.out.split("\n").filter(Boolean).map((line) => line.split("\t") as [commit: string, ref: string]);
    const head = refs.find((r) => r[1] === ref)?.[0] ?? refuse(`${this.main} has no pull request #${number}.`);
    const standard = await this.standard();
    const own = refs.filter((r) => r[0] === head && r[1] !== ref).map((r) => r[1].slice("refs/heads/".length)).filter((branch) => branch !== standard);
    const branch = own.length === 1 ? own[0]! : `pr-${number}`;
    const copy = own.length !== 1;
    if (!(await this.fetch(branch, copy ? ref : undefined))) refuse(`Pull request #${number} could not be fetched from ${this.remote}.`);
    return { branch, copy };
  }

  /** Whether every commit of `dir` is in the pull request that ended at `head`. */
  async isInPull(dir: string, number: number, head: string): Promise<boolean> {
    const known = async () => (await this.git(dir, ["merge-base", "--is-ancestor", "HEAD", head])).ok;
    return (await known()) || ((await this.overNetwork("fetch", "--no-write-fetch-head", this.remote!, `refs/pull/${number}/head`)).ok && (await known()));
  }

  async slug(): Promise<string | null> {
    return this.remote && slugOf((await this.run("config", "--get", `remote.${this.remote}.url`)).out);
  }

  /** The files in the shared folder that are not committed. The worktrees that a harness keeps in there are none. */
  leftInShared(): Promise<string[]> {
    const inside = this.trees.slice(1).map(({ path }) => relative(this.main, path)).filter((path) => !path.startsWith(".."));
    return uncommitted(this.git, this.main, inside);
  }

  /** Puts the shared folder back on its main branch, so a worktree can have `branch`. */
  async giveBack(branch: string): Promise<void> {
    const left = await this.leftInShared();
    if (left.length) refuse(`${branch} is checked out in the shared folder ${this.main} with ${count(left.length, "file")} not committed. Commit there what belongs to it, then call open_worktree again.`);
    const moved = await this.checkOut(this.main, "switch", await this.standard());
    if (!moved.ok) refuse(`${branch} is checked out in the shared folder ${this.main}, which could not go back to its main branch: ${moved.err}`);
  }

  async add(path: string, start: string, options: string[]): Promise<void> {
    await this.run("worktree", "prune");
    const made = await this.checkOut(this.main, "worktree", "add", ...options, path, start);
    if (!made.ok) refuse(`Git could not make the worktree: ${made.err}`);
  }

  /** Takes a worktree away. Without `force`, git itself refuses one with changes or new files, or that is locked. */
  async remove(path: string, force: boolean): Promise<void> {
    const removed = await this.git(this.main, ["worktree", "remove", ...(force ? ["--force", "--force"] : []), path], { timeoutMs: CHECKOUT_MS });
    if (!removed.ok) throw new Error(removed.err);
  }

  /** Gives the commits of a folder that is on no branch one, `name`, unless something else has them. */
  async keepHead(dir: string, name: string): Promise<void> {
    if (await this.isIn(["--branches", "--remotes", "--tags"], "HEAD", dir)) return;
    const kept = await this.git(dir, ["branch", "--no-track", name, "HEAD"]);
    if (!kept.ok) throw new Error(kept.err);
  }

  async deleteBranch(branch: string): Promise<void> {
    await this.run("branch", "-D", branch);
  }

  /** Brings the branch in `dir` to what the remote has of it. `missing` are the commits that stay behind, because the
   * branch has others or changes stand in the way. */
  async catchUp(dir: string, branch: string): Promise<{ came: number; missing: number }> {
    if (!(await this.fetch(branch)) && !(await this.hasTracked(branch))) return { came: 0, missing: 0 };
    const newest = `refs/remotes/${this.tracked(branch)}`;
    const behind = await this.commitsPast("HEAD", newest, dir);
    const moved = behind > 0 && (await this.checkOut(dir, "merge", "--ff-only", "--quiet", newest)).ok;
    return { came: moved ? behind : 0, missing: moved ? 0 : behind };
  }
}
