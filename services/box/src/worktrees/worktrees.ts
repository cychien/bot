// The bot's worktrees (spec/worktrees.md): every change to a repository gets a folder, a branch, ports and a preview of
// its own, so chats that work on one repository at the same time never touch each other's files. No chat owns one: the
// chat that last asked for a worktree has it, and any other can take it over while that chat is not at work.
import { randomBytes } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { mkdir, readdir, rmdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { type BuckyAnswer, type SessionId, type WorktreeReport, WORKTREES_LIMIT } from "../../../chat/src/wire.ts";
import type { Git } from "./git.ts";
import { copyLocal, digestOf, ignoredIn, localFiles } from "./localFiles.ts";
import { linkedGitDir, readRecord, type WorktreeRecord, writeRecord } from "./record.ts";
import { branchAt, count, Refusal, refuse, repositoriesIn, Repository, uncommitted } from "./repository.ts";

const FOLDER = ".worktrees";
const PORTS = { first: 10_000, last: 19_999, each: 10 };
const DAY_MS = 24 * 60 * 60_000;
const KEPT_MS = { withWork: 14 * DAY_MS, empty: DAY_MS };
const CLEANED_EVERY_MS = 10 * 60_000;
const OTHERS_SHOWN = 8;
const SESSIONS_KEPT = 20;
/** A harness gives a tool about a minute. */
const ANSWER_MS = 45_000;
const NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._/-]{0,58}[A-Za-z0-9])?$/;
const LABEL_MAX = 63;

/** A pull request, as GitHub tells of it. */
export interface Pull {
  number: number;
  /** The last commit it had. */
  head: string;
  closedAt: number | null;
}

export interface WorktreeHost {
  /** The folder every chat works from, which holds the repositories. */
  work: string;
  git: Git;
  /** Whether a chat is at work now. */
  working: (session: SessionId) => boolean;
  /** The newest pull request from a branch, or null while there is none. */
  pull: (slug: string, branch: string) => Promise<Pull | null>;
  /** The draft preview last made in a folder. */
  preview: (folder: string) => WorktreeReport["preview"];
  stopPreviews: (folder: string) => Promise<void>;
  /** The services this machine keeps running that name a folder. */
  services: (folder: string) => Promise<string[]>;
  endService: (name: string) => Promise<void>;
  endPrograms: (folder: string, workspace: string) => Promise<void>;
  /** Tells the Desk, in answer to the removal it asked for if one is given, and says whether that went. */
  report: (worktrees: WorktreeReport[], removal?: string) => boolean;
  /** `busy` may have changed. */
  changed?: () => void;
  now?: () => number;
}

interface Worktree {
  path: string;
  gitDir: string;
  /** The repository's shared folder. */
  main: string;
  name: string;
  record: WorktreeRecord;
}

function ago(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${count(minutes, "minute")} ago`;
  if (minutes < 48 * 60) return `${count(Math.floor(minutes / 60), "hour")} ago`;
  return `${count(Math.floor(minutes / 1440), "day")} ago`;
}

const folderOf = (branch: string) => branch.replaceAll("/", "-");
/** Ends the name of a worktree's folder. No folder has the name of one that is gone, so what a chat remembers of its own,
 * and the link of a preview, never lead to the work of another. */
const tagOf = (id: string) => `-${id.slice(0, 4)}`;
/** Cookies go by the host alone, so every folder has one of its own. */
const hostOf = (name: string, id: string) => `${(name.toLowerCase().slice(0, LABEL_MAX - tagOf(id).length) + tagOf(id)).replace(/[^a-z0-9]+/g, "-").replace(/^-/, "")}.localhost`;

export class Worktrees {
  private readonly host: WorktreeHost;
  private readonly git: Git;
  private readonly work: string;
  private readonly root: string;
  private readonly now: () => number;
  private readonly all = new Map<string, Worktree>();
  private readonly reserved = new Set<number>();
  private readonly line = new Map<string, Promise<unknown>>();
  private readonly loaded: Promise<void>;
  private told: string | null = null;
  private cleanedAt = 0;
  private tended = 0;

  constructor(host: WorktreeHost) {
    this.host = host;
    this.git = host.git;
    this.work = existsSync(host.work) ? realpathSync(host.work) : host.work;
    this.root = join(this.work, FOLDER);
    this.now = host.now ?? Date.now;
    this.loaded = this.load(this.root, 4);
  }

  /** `chat.open_worktree`: a worktree for a new change, or for one that goes on with a branch or a pull request. */
  open(session: SessionId, args: Record<string, unknown>): Promise<BuckyAnswer> {
    const late = { ok: true, text: "The worktree is still being made. Call open_worktree again with the same arguments." };
    return Promise.race([this.make(session, args), new Promise<BuckyAnswer>((tell) => setTimeout(tell, ANSWER_MS, late).unref())]);
  }

  private async make(session: SessionId, args: Record<string, unknown>): Promise<BuckyAnswer> {
    const said = (key: string) => (["string", "number"].includes(typeof args[key]) ? String(args[key]).trim() : "");
    const [folder, name, from, existing] = [said("repo"), said("name"), said("from"), said("continue")];
    try {
      await this.loaded;
      if (!folder) refuse("open_worktree needs repo, the repository's folder, such as brew-site.");
      if (!name === !existing) refuse("Give either name, for a new change, or continue, for a branch or pull request that exists.");
      if (from && !name) refuse("from goes with name: it says where a new change begins.");
      const { main } = await this.repository(folder);
      const text = await this.inOrder(main, async () => {
        const repo = await this.repository(main);
        return name ? this.begin(session, repo, name, from) : this.goOn(session, repo, existing);
      });
      await this.tell();
      return { ok: true, text };
    } catch (error) {
      if (error instanceof Refusal) return { ok: false, text: error.message };
      console.error("box: worktree:", error);
      return { ok: false, text: `The worktree could not be made. ${(error as Error).message}` };
    }
  }

  /** What a chat's harness must know about its worktrees before a turn, or null. `behind`: the harness did not see all
   * that happened in the chat. */
  note(session: SessionId, behind: boolean): string | null {
    const lines = this.of(session).flatMap((w) => {
      const branch = branchAt(w.gitDir) ?? w.name;
      if (w.record.sessions.at(-1) !== session) return [`Another chat went on with ${w.path}. Before you change anything there again, call chat.open_worktree with continue: "${branch}".`];
      return behind ? [`This chat makes its change on ${branch} in ${w.path}. ${this.address(w)}`] : [];
    });
    return lines.join("\n") || null;
  }

  /** A turn of `session` ended: looks at what it left in its worktrees, and now and then at what is done with. */
  settled(session: SessionId): Promise<void> {
    return this.tend(async () => {
      for (const w of this.of(session)) await this.careful(w, () => this.refresh(w));
      const [current] = this.byUse(this.of(session).filter((w) => w.record.sessions.at(-1) === session));
      if (current) {
        await this.careful(current, async () => {
          if (this.all.has(current.path)) this.record(current, { usedAt: Math.max(this.now(), current.record.usedAt) });
        });
      }
      await this.tell();
      if (this.now() - this.cleanedAt < CLEANED_EVERY_MS) return;
      this.cleanedAt = this.now();
      await this.clean();
    });
  }

  /** Whether it looks after worktrees now, which a machine that sleeps would cut off. */
  busy(): boolean {
    return this.tended > 0;
  }

  /** Tells the Desk of the worktrees when that is news, or `again` to one that may have missed it. */
  async tell(again = false, removal?: string): Promise<void> {
    await this.loaded;
    const list = this.reports();
    const text = JSON.stringify(list);
    if ((again || text !== this.told) && this.host.report(list, removal)) this.told = text;
  }

  /** The owner deletes one, with everything that is only in its folder. One whose chat is at work stays. */
  remove(id: string): Promise<void> {
    return this.tend(async () => {
      const w = [...this.all.values()].find((one) => one.record.id === id);
      if (w) {
        await this.careful(w, async () => {
          if (this.taken(w)) return;
          await this.refresh(w);
          if (!this.all.has(w.path)) return;
          for (const service of await this.host.services(w.path)) await this.host.endService(service);
          await this.take(w, { landed: false, force: true });
        });
      }
      await this.tell(true, id);
    });
  }

  /** Removes the worktrees that are done with and hold nothing that would be lost. */
  async clean(): Promise<void> {
    await this.loaded;
    for (const w of [...this.all.values()]) {
      await this.careful(w, async () => {
        if (this.taken(w)) return;
        await this.refresh(w);
        if (!this.all.has(w.path) || w.record.changes > 0 || existsSync(join(w.gitDir, "locked"))) return;
        const landed = await this.landed(w);
        if (!landed && this.now() - w.record.usedAt < (await this.keptFor(w))) return;
        if ((await this.host.services(w.path)).length || this.taken(w)) return;
        await this.take(w, { landed, force: false });
      });
    }
    await this.tell();
  }

  private async tend(work: () => Promise<void>): Promise<void> {
    this.tended++;
    try {
      await this.loaded;
      await work();
    } finally {
      this.tended--;
      this.host.changed?.();
    }
  }

  private async load(dir: string, depth: number): Promise<void> {
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      if (!entry.isDirectory()) continue;
      const path = join(dir, entry.name);
      const gitDir = linkedGitDir(path);
      if (gitDir === null) {
        if (depth > 0) await this.load(path, depth - 1);
        continue;
      }
      const record = readRecord(gitDir);
      if (record) this.keep(path, gitDir, record);
    }
  }

  private record(w: Worktree, news: Partial<WorktreeRecord>): void {
    const before = JSON.stringify(w.record);
    Object.assign(w.record, news);
    if (JSON.stringify(w.record) !== before) writeRecord(w.gitDir, w.record);
  }

  private keep(path: string, gitDir: string, record: WorktreeRecord): Worktree {
    const common = resolve(gitDir, "../..");
    const w = { path, gitDir, main: basename(common) === ".git" ? dirname(common) : common, name: basename(path, tagOf(record.id)), record };
    this.all.set(path, w);
    return w;
  }

  private reports(): WorktreeReport[] {
    return this.byUse([...this.all.values()]).slice(0, WORKTREES_LIMIT).map(({ path, gitDir, main, name, record: { id, sessions, usedAt, changes } }) => (
      { id, repo: this.nameOf(main), name, branch: branchAt(gitDir), session: sessions.at(-1)!, usedAt, changes, preview: this.host.preview(path) }
    ));
  }

  private byUse(list: Worktree[]): Worktree[] {
    return list.toSorted((a, b) => b.record.usedAt - a.record.usedAt);
  }

  private of(session: SessionId): Worktree[] {
    return [...this.all.values()].filter((w) => w.record.sessions.includes(session));
  }

  private in(main: string): Worktree[] {
    return [...this.all.values()].filter((w) => w.main === main && existsSync(w.path));
  }

  private on(main: string, branch: string): Worktree | undefined {
    return this.in(main).find((w) => branchAt(w.gitDir) === branch);
  }

  /** The worktree whose branch, or else whose folder, has that name. */
  private named(main: string, name: string): Worktree | undefined {
    return this.on(main, name) ?? this.in(main).find((w) => w.name === folderOf(name));
  }

  /** The shared folder of a repository as a path from the workspace. */
  private nameOf(main: string): string {
    return relative(this.work, main) || basename(main);
  }

  /** Whether the chat that has it is at work now. */
  private taken(w: Worktree): boolean {
    return this.host.working(w.record.sessions.at(-1)!);
  }

  private usedAt(w: Worktree): number {
    const touched = ["index", "HEAD", "logs/HEAD"].map((file) => statSync(join(w.gitDir, file), { throwIfNoEntry: false })?.mtimeMs ?? 0);
    return Math.round(Math.max(w.record.usedAt, ...touched));
  }

  /** Work on one repository, one piece after another. */
  private inOrder<T>(main: string, work: () => Promise<T>): Promise<T> {
    const done = (this.line.get(main) ?? Promise.resolve()).catch(() => {}).then(work);
    this.line.set(main, done);
    return done.finally(() => {
      if (this.line.get(main) === done) this.line.delete(main);
    });
  }

  private async careful(w: Worktree, work: () => Promise<void>): Promise<void> {
    await this.inOrder(w.main, work).catch((error) => console.error(`box: worktree ${w.path}:`, error));
  }

  private async repository(folder: string): Promise<Repository> {
    const path = resolve(this.work, folder.replace(/^~(?=\/|$)/, homedir()));
    if (!existsSync(path)) {
      const here = (await readdir(this.work, { withFileTypes: true })).filter((entry) => entry.isDirectory() && existsSync(join(this.work, entry.name, ".git")));
      refuse(`There is no folder ${path}. ${here.length ? `The repositories here are ${here.map((entry) => entry.name).join(", ")}. ` : ""}Clone a repository into ${this.work} first.`);
    }
    const repo = (await Repository.at(this.git, path)) ?? refuse(`${path} is not a git repository, so it has no worktrees. Work in it directly.`);
    const inside = relative(this.work, repo.main);
    if (inside.startsWith("..") || isAbsolute(inside)) refuse(`${repo.main} is outside the workspace. Clone the repository into ${this.work} first.`);
    return repo;
  }

  private async begin(session: SessionId, repo: Repository, name: string, from: string): Promise<string> {
    const own = this.named(repo.main, name);
    if (own?.record.sessions.includes(session)) return this.join(session, repo, own, []);
    if (own) refuse(`${name} is another chat's worktree. To go on with that work pass continue: "${name}". For a change of your own choose another name.`);
    if (!NAME.test(name) || !(await this.git(repo.main, ["check-ref-format", "--branch", name])).ok) refuse(`Git cannot name a branch ${JSON.stringify(name)}. Use a short name such as fix-login.`);
    const standard = await repo.standard();
    const base = from || standard;
    const [fetched, taken] = await Promise.all([repo.fetch(base), repo.isOnRemote(name)]);
    if (taken || (await repo.hasLocal(name))) refuse(`There already is a branch ${name}. To go on with it pass continue: "${name}". For a new change choose another name.`);
    const start = !from && (await repo.hasTracked(base)) ? repo.tracked(base) : await repo.startOf(base);
    if (start === null) refuse(from ? `There is no branch, tag or commit ${from} to begin from.` : `${repo.main} has no commits yet. Make the first one there.`);
    const { short, at, subject } = await repo.describe(start);
    const w = await this.add(session, repo, name, start, ["--no-track", "-b", name]);
    const [behind, source] = [!from && start !== base ? await repo.commitsPast(start, `refs/heads/${base}`) : 0, from ? this.on(repo.main, from) : undefined];
    const left = source ? await uncommitted(this.git, source.path) : [];
    return this.answer(session, repo, w, `a new branch from ${start} at ${short} (${ago(this.now() - at)}: ${subject})`, [
      ...this.setup(repo, w),
      ...(!fetched && start === repo.tracked(base) ? [`${repo.remote} could not be reached, so it begins from what this machine had of ${base}.`] : []),
      ...(behind ? [`${base} in the shared folder has ${count(behind, "commit")} that ${start} lacks. They are not in here.`] : []),
      ...(left.length ? [`${source!.path} has ${count(left.length, "file")} not committed. They are not in here.`] : []),
      ...(await this.leftInShared(repo)),
    ]);
  }

  private async goOn(session: SessionId, repo: Repository, existing: string): Promise<string> {
    const [, hash, link] = /^(?:#?(\d+)|.*\/pull\/(\d+)\/?)$/.exec(existing) ?? [];
    const number = Number(hash ?? link ?? 0);
    const { branch, copy } = number ? await repo.branchOfPull(number) : { branch: existing, copy: false };
    const notes = copy ? [`The branch of #${number} is in a fork or gone, so this is a copy of its commits. Pushing it does not change the pull request.`] : [];
    const standard = await repo.standard();
    if (branch === standard) refuse(`${branch} is the main branch, which stays in the shared folder. Give your change a name instead.`);
    const ours = this.on(repo.main, branch);
    if (ours) return this.join(session, repo, ours, notes);
    const tree = repo.trees.find((one) => one.branch === branch);
    if (tree?.path === repo.main) {
      await repo.giveBack(branch);
      notes.push(`${branch} was checked out in the shared folder, which is back on ${standard}.`);
    } else if (tree) refuse(`${branch} is checked out in ${tree.path}, a worktree that open_worktree did not make. Go on there if no other chat uses it. Otherwise begin a change of your own with name and from: "${branch}".`);
    if (!number) await repo.fetch(branch);
    const local = await repo.hasLocal(branch);
    if (!local && !(await repo.hasTracked(branch))) {
      const made = this.named(repo.main, branch) ?? refuse(`There is no branch ${branch}.${this.others(session, repo.main)}`);
      return this.join(session, repo, made, [...notes, `There is no branch ${branch} any more. This is the folder that was made for it.`]);
    }
    const w = await this.add(session, repo, branch, local ? branch : repo.tracked(branch), local ? [] : ["--track", "-b", branch]);
    return this.answer(session, repo, w, "a branch that existed already", [...this.setup(repo, w), ...(await this.catchUp(repo, w)), ...notes]);
  }

  private async join(session: SessionId, repo: Repository, w: Worktree, notes: string[]): Promise<string> {
    const own = w.record.sessions.at(-1) === session;
    if (!own && this.taken(w)) refuse(`Another chat is working in ${w.path} now, so leave it alone. Finish without it, or begin a change of your own with name and from: "${branchAt(w.gitDir) ?? w.name}".`);
    const news = await this.catchUp(repo, w);
    const now = this.now();
    this.record(w, { sessions: [...w.record.sessions.filter((other) => other !== session), session].slice(-SESSIONS_KEPT), openedAt: now, usedAt: now });
    await this.refresh(w);
    const { changes } = w.record;
    return this.answer(session, repo, w, `as ${own ? "this" : "another"} chat left it`, [...(changes ? [`It has ${count(changes, "change")} not committed.`] : []), ...news, ...notes]);
  }

  private async catchUp(repo: Repository, w: Worktree): Promise<string[]> {
    const branch = branchAt(w.gitDir);
    if (!branch) return [];
    const { came, missing } = await repo.catchUp(w.path, branch);
    return [
      ...(came ? [`It now has ${count(came, "newer commit")} from ${repo.tracked(branch)}.`] : []),
      ...(missing ? [`${repo.tracked(branch)} has ${count(missing, "commit")} that this branch lacks.`] : []),
    ];
  }

  private async add(session: SessionId, repo: Repository, branch: string, start: string, options: string[]): Promise<Worktree> {
    const id = randomBytes(6).toString("hex");
    const path = join(this.root, this.nameOf(repo.main), folderOf(branch) + tagOf(id));
    await mkdir(this.root, { recursive: true });
    // The workspace can be a repository itself, which would list them as new files.
    if (!existsSync(join(this.root, ".gitignore"))) await writeFile(join(this.root, ".gitignore"), "*\n");
    const port = this.reserve();
    try {
      await repo.add(path, start, options);
      const files = await this.bringFiles(repo.main, path);
      const now = this.now();
      const record = { id, sessions: [session], port, files, openedAt: now, usedAt: now, changes: 0 };
      const gitDir = linkedGitDir(path)!;
      writeRecord(gitDir, record);
      return this.keep(path, gitDir, record);
    } finally {
      this.reserved.delete(port);
    }
  }

  private reserve(): number {
    const taken = new Set([...this.reserved, ...[...this.all.values()].map((w) => w.record.port)]);
    for (let port = PORTS.first; port < PORTS.last; port += PORTS.each) {
      if (taken.has(port)) continue;
      this.reserved.add(port);
      return port;
    }
    return refuse("Every port for worktrees is taken. Ask the owner to delete some worktrees in Bot info.");
  }

  /** Copies what git ignores but the app needs: from the shared folder, and what that lacks from the worktree last used. */
  private async bringFiles(main: string, path: string): Promise<Record<string, string>> {
    const files: Record<string, string> = {};
    for (const from of [main, ...this.byUse(this.in(main)).slice(0, 1).map((w) => w.path)]) {
      for (const file of await ignoredIn(this.git, path, await localFiles(this.git, from))) {
        if (existsSync(join(path, file))) continue;
        await copyLocal(from, path, file).catch((error) => console.error(`box: ${join(from, file)} for a worktree:`, error));
        const digest = await digestOf(join(path, file));
        if (digest !== null) files[file] = digest;
      }
    }
    return files;
  }

  /** Copies to the shared folder what git ignores there and only the worktree has. */
  private async returnFiles(w: Worktree): Promise<void> {
    const files = await ignoredIn(this.git, w.main, await localFiles(this.git, w.path));
    const copies = await Promise.allSettled(files.filter((file) => !existsSync(join(w.main, file))).map((file) => copyLocal(w.path, w.main, file)));
    const failed = copies.find((copy) => copy.status === "rejected");
    if (failed) throw failed.reason;
  }

  private setup(repo: Repository, w: Worktree): string[] {
    const copied = Object.keys(w.record.files);
    const guide = ["AGENTS.md", "CLAUDE.md"].find((file) => existsSync(join(w.path, file)));
    return [
      `${copied.length ? `It has a copy of ${copied.join(", ")}, which git ignores. ` : ""}Packages are not installed in it yet.`,
      ...(existsSync(join(w.path, ".gitmodules")) ? ["Run git submodule update --init in it."] : []),
      ...(guide ? [`Read its ${guide} first.`] : []),
      ...(repo.remote === null ? [`The repository has no remote. Once the change is done, bring it to the shared folder: git -C ${repo.main} merge ${branchAt(w.gitDir)}.`] : []),
    ];
  }

  private async leftInShared(repo: Repository): Promise<string[]> {
    const left = await repo.leftInShared();
    return left.length ? [`The shared folder ${repo.main} has ${count(left.length, "file")} not committed. They are not in here.`] : [];
  }

  private answer(session: SessionId, repo: Repository, w: Worktree, how: string, notes: string[]): string {
    const branch = branchAt(w.gitDir);
    return [
      `Make this change in ${w.path}${branch ? `, on ${branch}` : ""}, ${how}.`,
      "Do everything for it there: edits, commands, servers, commits and previews.",
      this.address(w),
      ...notes,
    ].join("\n") + this.others(session, repo.main, w);
  }

  private address({ name, record: { id, port } }: Worktree): string {
    return `Ports ${port} to ${port + PORTS.each - 1} are its own. Open its app in Chrome at http://${hostOf(name, id)}:${port}, a host of its own that keeps its sign-ins apart. Programs and curl use localhost:${port}.`;
  }

  private others(session: SessionId, main: string, besides?: Worktree): string {
    const rows = this.byUse(this.in(main).filter((w) => w !== besides)).slice(0, OTHERS_SHOWN).map((w) => {
      const branch = branchAt(w.gitDir);
      const own = w.record.sessions.at(-1) === session;
      const now = !own && this.taken(w) ? "another chat is working in it now" : `${own ? "this chat" : "another chat"} used it ${ago(this.now() - w.record.usedAt)}`;
      return `- ${w.name}${branch && branch !== w.name ? ` on ${branch}` : ""}: ${now}`;
    });
    return rows.length ? `\nOther worktrees of ${this.nameOf(main)}:\n${rows.join("\n")}` : "";
  }

  /** Looks at one worktree again, and lets go of one that is gone. */
  private async refresh(w: Worktree): Promise<void> {
    if (!existsSync(w.path) || !existsSync(w.gitDir)) {
      this.all.delete(w.path);
      return this.stopPreviews(w);
    }
    const lost = await Promise.all([uncommitted(this.git, w.path), this.changedFiles(w), this.aheadInside(w)]);
    this.record(w, { usedAt: this.usedAt(w), changes: new Set(lost.flat()).size });
  }

  /** The files git ignores that were changed in it and are different in the shared folder, or that would be new there. */
  private async changedFiles(w: Worktree): Promise<string[]> {
    const files = await localFiles(this.git, w.path);
    const welcome = await ignoredIn(this.git, w.main, files);
    const changed = await Promise.all(files.map(async (file) => {
      if (!existsSync(join(w.main, file))) return !welcome.includes(file);
      const [here, shared] = await Promise.all([digestOf(join(w.path, file)), digestOf(join(w.main, file))]);
      return here !== shared && here !== w.record.files[file];
    }));
    return files.filter((_, i) => changed[i]);
  }

  /** The repositories inside it with commits that are nowhere else. */
  private async aheadInside(w: Worktree): Promise<string[]> {
    const inside = (await repositoriesIn(this.git, w.path)).filter((path) => existsSync(join(w.path, path, ".git")));
    const ahead = await Promise.all(inside.map(async (path) => {
      const pinned = await this.git(w.main, ["rev-parse", "--verify", "--quiet", `:${path}`]);
      const own = await this.git(join(w.path, path), ["rev-list", "--count", "--ignore-missing", "HEAD", "--branches", "--not", "--remotes", ...(pinned.ok ? [pinned.out.trim()] : [])]);
      return !own.ok || Number(own.out) > 0;
    }));
    return inside.filter((_, i) => ahead[i]);
  }

  /** Whether the pull request of its branch closed since a chat last asked for it, with every commit of it. */
  private async landed(w: Worktree): Promise<boolean> {
    const branch = branchAt(w.gitDir);
    const repo = branch ? await Repository.at(this.git, w.main) : null;
    const slug = await repo?.slug();
    const pull = slug ? await this.host.pull(slug, branch!).catch(() => null) : null;
    return !!pull?.closedAt && pull.closedAt > w.record.openedAt && repo!.isInPull(w.path, pull.number, pull.head);
  }

  /** How long it stays while no chat uses it. */
  private async keptFor(w: Worktree): Promise<number> {
    return (await (await this.repository(w.main)).isInMain(w.path)) ? KEPT_MS.empty : KEPT_MS.withWork;
  }

  private async take(w: Worktree, { landed, force }: { landed: boolean; force: boolean }): Promise<void> {
    const branch = branchAt(w.gitDir);
    const repo = await this.repository(w.main);
    await this.returnFiles(w).catch((error) => {
      if (!force) throw error;
      console.error(`box: worktree ${w.path}:`, error);
    });
    await this.host.endPrograms(w.path, this.work);
    await this.stopPreviews(w);
    if (!branch) await repo.keepHead(w.path, basename(w.path));
    // Git takes no worktree with submodules away without it, however clean.
    await repo.remove(w.path, force || (await repositoriesIn(this.git, w.path)).length > 0);
    this.all.delete(w.path);
    if (branch && (landed || (await repo.isKept(branch)))) await repo.deleteBranch(branch);
    await rmdir(dirname(w.path)).catch(() => {});
  }

  private async stopPreviews(w: Worktree): Promise<void> {
    await this.host.stopPreviews(w.path).catch((error) => console.error(`box: preview of ${w.path}:`, error));
  }
}
