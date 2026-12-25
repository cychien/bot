import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import type { WorktreeReport } from "../../chat/src/wire.ts";
import { newestPull } from "../src/preview/cleanup.ts";
import type { ServiceName } from "../src/preview/names.ts";
import { StateDir } from "../src/preview/state.ts";
import { gitOf } from "../src/worktrees/git.ts";
import { draftsIn, servicesIn } from "../src/worktrees/machine.ts";
import { linkedGitDir, readRecord } from "../src/worktrees/record.ts";
import { slugOf } from "../src/worktrees/repository.ts";
import { type Pull, type WorktreeHost, Worktrees } from "../src/worktrees/worktrees.ts";

const [A, B, C] = ["a", "b", "c"].map((c) => `${c.repeat(8)}-0000-4000-8000-000000000000`) as [string, string, string];
const DAY = 24 * 60 * 60_000;
/** An address that leads to the remote only with the bot's sign-in. */
const SIGNED_IN = "https://git.invalid/shop.git";
const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function put(dir: string, files: Record<string, string>): void {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
}

function commit(dir: string, message: string, files: Record<string, string>): string {
  put(dir, files);
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", message);
  return git(dir, "rev-parse", "HEAD");
}

const nameOf = (folder: string) => basename(folder).replace(/-[0-9a-f]{4}$/, "");

/** A workspace with the repository `shop`, cloned from a remote that works like GitHub's: pull requests are refs. */
function workspace(t: TestContext, { remote = true } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "worktrees-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const work = join(root, "work");
  const shop = join(work, "shop");
  const origin = join(root, "shop.git");
  mkdirSync(shop, { recursive: true });
  git(shop, "init", "-q", "-b", "main");
  commit(shop, "first", { "page.txt": "hello\n", ".gitignore": ".env*\nnode_modules/\n" });
  if (remote) {
    git(root, "clone", "-q", "--bare", shop, origin);
    git(shop, "remote", "add", "origin", origin);
    git(shop, "fetch", "-q", "origin");
    git(shop, "remote", "set-head", "origin", "main");
  }
  const world = {
    working: new Set<string>(),
    pulls: new Map<string, Pull>(),
    previews: new Map<string, WorktreeReport["preview"]>(),
    services: [] as string[],
    log: [] as string[],
    reports: [] as WorktreeReport[][],
    removals: [] as (string | undefined)[],
    busy: [] as boolean[],
    online: true,
    statusFails: false,
    now: Date.now(),
  };
  const insteadOf = (url: string, instead: string) => ({ ...env, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `url.${url}.insteadOf`, GIT_CONFIG_VALUE_0: instead });
  const real = gitOf(env, async () => (world.online ? insteadOf(`file://${origin}`, SIGNED_IN) : insteadOf(join(root, "nowhere"), origin)));
  const host: WorktreeHost = {
    work,
    git: async (cwd, args, options) => (world.statusFails && args[0] === "status" ? { ok: false, out: "", err: "timed out" } : real(cwd, args, options)),
    working: (session) => world.working.has(session),
    pull: async (_slug, branch) => world.pulls.get(branch) ?? null,
    preview: (folder) => world.previews.get(folder) ?? null,
    stopPreviews: async (folder) => void (world.previews.delete(folder) && world.log.push(`stopped the preview of ${nameOf(folder)}`)),
    services: async () => world.services,
    endService: async (name) => void world.log.push(`ended the service ${name}`),
    endPrograms: async (folder) => void world.log.push(`ended programs in ${nameOf(folder)}`),
    report: (list, removal) => (world.reports.push(list), world.removals.push(removal), true),
    changed: () => world.busy.push(worktrees.busy()),
    now: () => world.now,
  };
  const start = () => new Worktrees(host);
  const worktrees: Worktrees = start();
  const folder = (name: string) => {
    const all = join(work, ".worktrees", "shop");
    return join(all, (existsSync(all) && readdirSync(all).find((one) => nameOf(one) === name)) || name);
  };
  const open = async (session: string, args: object) => {
    const answer = await worktrees.open(session, { repo: "shop", ...args });
    assert.ok(answer.ok, answer.text);
    return answer.text;
  };
  const refused = async (session: string, args: object) => {
    const answer = await worktrees.open(session, { repo: "shop", ...args });
    assert.ok(!answer.ok, answer.text);
    return answer.text;
  };
  /** Another clone, as a colleague has it. */
  const elsewhere = () => {
    const dir = join(root, "elsewhere");
    if (!existsSync(dir)) git(root, "clone", "-q", origin, dir);
    return dir;
  };
  const last = () => world.reports.at(-1)!;
  return { root, work, shop, origin, world, worktrees, start, folder, open, refused, elsewhere, last };
}

describe("a change of its own", () => {
  test("two chats change the same line at the same time, and neither sees the other's or touches the shared folder", async (t) => {
    const { shop, folder, open, worktrees, last } = workspace(t);
    const [red, blue] = await Promise.all([open(A, { name: "red" }), open(B, { name: "blue" })]);
    assert.match(red, new RegExp(`^Make this change in ${folder("red")}, on red, a new branch from origin/main at [0-9a-f]+ \\(just now: first\\)\\.`));
    commit(folder("red"), "red", { "page.txt": "red\n" });
    commit(folder("blue"), "blue", { "page.txt": "blue\n" });
    assert.deepEqual([shop, folder("red"), folder("blue")].map((dir) => readFileSync(join(dir, "page.txt"), "utf8")), ["hello\n", "red\n", "blue\n"]);
    assert.equal(git(shop, "status", "--porcelain"), "");
    assert.equal(git(shop, "branch", "--show-current"), "main");
    const ports = [red, blue].map((text) => /Ports (\d+) to (\d+)/.exec(text)!.slice(1).map(Number));
    assert.deepEqual(ports.map(([first, last]) => last! - first!), [9, 9]);
    assert.equal(Math.abs(ports[0]![0]! - ports[1]![0]!), 10);
    assert.match(red, new RegExp(`http://${basename(folder("red"))}\\.localhost:\\d+`));

    git(shop, "worktree", "remove", "--force", folder("red"));
    await worktrees.settled(A);
    assert.deepEqual(last().map(({ name }) => name), ["blue"]);
    assert.equal(readFileSync(join(folder("blue"), "page.txt"), "utf8"), "blue\n");
    assert.match(await open(B, { name: "blue" }), /as this chat left it/);
  });

  test("it begins from what the remote has now, not from what the shared folder has", async (t) => {
    const { shop, folder, open, elsewhere } = workspace(t);
    commit(elsewhere(), "newer", { "page.txt": "newer\n" });
    git(elsewhere(), "push", "-q");
    commit(shop, "only here", { "local.txt": "x" });
    put(shop, { "page.txt": "half done\n" });
    const text = await open(A, { name: "fix/header" });
    assert.equal(readFileSync(join(folder("fix-header"), "page.txt"), "utf8"), "newer\n");
    assert.equal(git(folder("fix-header"), "branch", "--show-current"), "fix/header");
    assert.match(text, /main in the shared folder has 1 commit that origin\/main lacks\. They are not in here\./);
    assert.match(text, /The shared folder \S+ has 1 file not committed\. They are not in here\./);
    assert.match(text, /http:\/\/fix-header-[0-9a-f]{4}\.localhost:/);
    assert.equal(git(folder("fix-header"), "config", "--default", "none", "--get", "branch.fix/header.merge"), "none");
  });

  test("while the remote cannot be reached it begins from what the machine has, and says so", async (t) => {
    const { world, open, folder, worktrees } = workspace(t);
    world.online = false;
    const text = await open(A, { name: "offline" });
    assert.match(text, /origin could not be reached, so it begins from what this machine had of main\./);
    assert.ok(existsSync(join(folder("offline"), "page.txt")));
    assert.match((await worktrees.open(A, { repo: "shop", continue: "#4" })).text, /origin could not be reached/);
  });

  test("the same name gives the chat its folder again, and another chat a reason", async (t) => {
    const { open, refused, shop } = workspace(t);
    const first = await open(A, { name: "red" });
    const again = await open(A, { name: "red" });
    assert.match(again, /as this chat left it/);
    assert.equal(/Ports \d+/.exec(again)![0], /Ports \d+/.exec(first)![0]);
    assert.match(await refused(B, { name: "red" }), /red is another chat's worktree\. To go on with that work pass continue: "red"/);
    git(shop, "branch", "old");
    assert.match(await refused(B, { name: "old" }), /There already is a branch old\. To go on with it pass continue: "old"/);
  });

  test("a call that the harness repeats before the first is done gets the same worktree", async (t) => {
    const { open, last } = workspace(t);
    const answers = await Promise.all([open(A, { name: "red" }), open(A, { name: "red" })]);
    assert.deepEqual(answers.map((text) => /a new branch from|as this chat left it/.exec(text)?.[0]).sort(), ["a new branch from", "as this chat left it"]);
    assert.equal(last().length, 1);
  });

  test("a name taken on the remote alone is taken", async (t) => {
    const { refused, elsewhere } = workspace(t);
    git(elsewhere(), "push", "-q", "origin", "HEAD:refs/heads/theirs");
    assert.match(await refused(A, { name: "theirs" }), /There already is a branch theirs/);
  });

  test("it can begin from another branch or commit, and says what that chat did not commit", async (t) => {
    const { open, refused, folder } = workspace(t);
    await open(A, { name: "pricing" });
    const head = commit(folder("pricing"), "prices", { "prices.txt": "1" });
    put(folder("pricing"), { "draft.txt": "x" });
    const text = await open(B, { name: "pricing-faq", from: "pricing" });
    assert.equal(git(folder("pricing-faq"), "rev-parse", "HEAD"), head);
    assert.match(text, /a new branch from pricing at/);
    assert.match(text, new RegExp(`${folder("pricing")} has 1 file not committed\\. They are not in here\\.`));
    assert.match(await open(B, { name: "from-commit", from: head.slice(0, 10) }), /a new branch from/);
    assert.match(await refused(B, { name: "nowhere", from: "missing" }), /There is no branch, tag or commit missing to begin from\./);
  });

  test("a repository without a remote begins from the shared folder's branch and says how the change gets back", async (t) => {
    const { shop, folder, open } = workspace(t, { remote: false });
    const text = await open(A, { name: "red" });
    assert.match(text, /a new branch from main at/);
    assert.ok(text.includes(`The repository has no remote. Once the change is done, bring it to the shared folder: git -C ${shop} merge red.`));
    commit(folder("red"), "red", { "page.txt": "red\n" });
    git(shop, "merge", "-q", "red");
    assert.equal(readFileSync(join(shop, "page.txt"), "utf8"), "red\n");
  });

  test("what is no repository, or not in the workspace, is refused in words that say what to do", async (t) => {
    const { worktrees, work, root, refused } = workspace(t);
    mkdirSync(join(work, "notes"));
    mkdirSync(join(work, "new"));
    git(join(work, "new"), "init", "-q", "-b", "main");
    git(root, "init", "-q", "outside");
    const say = async (args: object) => (await worktrees.open(A, args as Record<string, unknown>)).text;
    assert.match(await say({ repo: "notes", name: "x" }), /notes is not a git repository, so it has no worktrees\. Work in it directly\./);
    assert.match(await say({ repo: "gone", name: "x" }), /There is no folder \S+gone\. The repositories here are new, shop\. Clone/);
    assert.match(await say({ repo: join(root, "outside"), name: "x" }), /outside the workspace/);
    assert.match(await say({ repo: "new", name: "x" }), /has no commits yet\. Make the first one there\./);
    assert.match(await say({ name: "x" }), /needs repo/);
    assert.match(await refused(A, {}), /Give either name/);
    assert.match(await refused(A, { name: "x", continue: "y" }), /Give either name/);
    assert.match(await refused(A, { continue: "y", from: "main" }), /from goes with name/);
    for (const name of ["-x", "a..b", "a b", "x/", "x.lock", "../../up"]) assert.match(await refused(A, { name }), /Git cannot name a branch/, name);
  });

  test("a clone that has not every file gets those of a worktree with the bot's sign-in", async (t) => {
    const { work, shop, origin, folder, open, elsewhere } = workspace(t);
    rmSync(shop, { recursive: true });
    git(origin, "config", "uploadpack.allowFilter", "true");
    git(work, "clone", "-q", "--filter=blob:none", `file://${origin}`, "shop");
    git(shop, "remote", "set-url", "origin", SIGNED_IN);
    commit(elsewhere(), "newer", { "page.txt": "newer\n" });
    git(elsewhere(), "push", "-q", "origin", "main");
    await open(A, { name: "red" });
    assert.equal(readFileSync(join(folder("red"), "page.txt"), "utf8"), "newer\n");
  });

  test("a folder inside the repository or inside one of its worktrees means the repository", async (t) => {
    const { open, shop, folder } = workspace(t);
    mkdirSync(join(shop, "node_modules", "x"), { recursive: true });
    await open(A, { repo: join(shop, "node_modules"), name: "red" });
    await open(A, { repo: folder("red"), name: "blue" });
    assert.ok(existsSync(folder("blue")));
  });
});

describe("the files git ignores", () => {
  test("environment files come along as copies, and what one worktree has goes to the next", async (t) => {
    const { shop, folder, open } = workspace(t);
    put(shop, { ".env": "KEY=1", "node_modules/pkg/.env": "not mine" });
    assert.match(await open(A, { name: "red" }), /It has a copy of \.env, which git ignores\. Packages are not installed in it yet\./);
    put(folder("red"), { ".env": "KEY=2" });
    assert.equal(readFileSync(join(shop, ".env"), "utf8"), "KEY=1");
    assert.ok(!existsSync(join(folder("red"), "node_modules")));
    rmSync(join(shop, ".env"));
    await open(B, { name: "blue" });
    assert.equal(readFileSync(join(folder("blue"), ".env"), "utf8"), "KEY=2");
  });

  test("a key goes only where git ignores it, so that no commit takes it along", async (t) => {
    const { shop, folder, open } = workspace(t);
    commit(shop, "ignore no keys", { ".gitignore": "node_modules/\n" });
    git(shop, "push", "-q", "origin", "main");
    await open(A, { name: "red" });
    commit(folder("red"), "ignore keys", { ".gitignore": ".env\n" });
    put(folder("red"), { ".env": "KEY=1" });
    assert.doesNotMatch(await open(B, { name: "blue" }), /\.env/);
    assert.equal(git(folder("blue"), "status", "--porcelain"), "");
    assert.match(await open(C, { name: "green", from: "red" }), /It has a copy of \.env/);
  });

  test("one that cannot be read, or that leads nowhere, is left out", async (t) => {
    const { shop, folder, open } = workspace(t);
    put(shop, { ".env": "KEY=1", ".env.root": "KEY=2" });
    chmodSync(join(shop, ".env.root"), 0o000);
    symlinkSync("/nowhere/at/all", join(shop, ".env.linked"));
    assert.match(await open(A, { name: "red" }), /It has a copy of \.env, which git ignores/);
  });

  test(".worktreeinclude names them instead, in the syntax of .gitignore", async (t) => {
    const { shop, folder, open } = workspace(t);
    commit(shop, "include", { ".gitignore": ".env*\ncerts/\nconfig/\n*.pem\n", ".worktreeinclude": "# local\n.env*\n!.env.prod\n/certs/\nconfig/local.json\n" });
    git(shop, "push", "-q", "origin", "main");
    put(shop, { ".env": "1", ".env.prod": "2", "apps/web/.env.local": "3", "certs/a.crt": "4", "config/local.json": "5", "config/other.json": "6", "x.pem": "7" });
    await open(A, { name: "red" });
    const came = [".env", ".env.prod", "apps/web/.env.local", "certs/a.crt", "config/local.json", "config/other.json", "x.pem"].filter((file) => existsSync(join(folder("red"), file)));
    assert.deepEqual(came, [".env", "apps/web/.env.local", "certs/a.crt", "config/local.json"]);
  });
});

describe("a folder that .worktreeinclude names", () => {
  test("comes with its links as they are, but without the worktrees that a harness keeps in it", async (t) => {
    const { shop, folder, open } = workspace(t);
    commit(shop, "include", { ".gitignore": "tools/\n.claude/\n", ".worktreeinclude": "tools/\n.claude/\n" });
    git(shop, "push", "-q", "origin", "main");
    put(shop, { "tools/lib/run.js": "1", ".claude/settings.local.json": "{}" });
    symlinkSync("lib/run.js", join(shop, "tools/run"));
    symlinkSync("gone", join(shop, "tools/nowhere"));
    git(shop, "worktree", "add", "-q", "--detach", join(shop, ".claude/worktrees/own"));
    await open(A, { name: "red" });
    assert.deepEqual([readlinkSync(join(folder("red"), "tools/run")), readFileSync(join(folder("red"), "tools/run"), "utf8")], ["lib/run.js", "1"]);
    assert.deepEqual([existsSync(join(folder("red"), ".claude/settings.local.json")), existsSync(join(folder("red"), ".claude/worktrees/own"))], [true, false]);
  });

  test("counts as changed once something in it is, unless it is as large as one of packages or of a build", async (t) => {
    const w = workspace(t);
    commit(w.shop, "include", { ".gitignore": "certs/\nnode_modules/\n", ".worktreeinclude": "certs/\nnode_modules/\n" });
    git(w.shop, "push", "-q", "origin", "main");
    put(w.shop, { "certs/a.crt": "1", "certs/deep/b.crt": "2" });
    put(w.shop, Object.fromEntries(Array.from({ length: 1001 }, (_, i) => [`node_modules/${i}.js`, "1"])));
    await w.open(A, { name: "red" });
    put(w.folder("red"), { "node_modules/new.js": "1" });
    await w.worktrees.settled(A);
    assert.equal(w.last()[0]!.changes, 0);
    put(w.folder("red"), { "certs/deep/b.crt": "changed" });
    await w.worktrees.settled(A);
    assert.equal(w.last()[0]!.changes, 1);
  });
});

describe("going on with a change", () => {
  test("another chat takes over once the one that has it is not at work, and the first must ask again", async (t) => {
    const { world, worktrees, folder, open, refused, last } = workspace(t);
    await open(A, { name: "red" });
    put(folder("red"), { "page.txt": "half\n" });
    world.working.add(A);
    assert.match(await refused(B, { continue: "red" }), /Another chat is working in \S+\/red-\w+ now, so leave it alone\./);
    world.working.clear();
    const text = await open(B, { continue: "red" });
    assert.match(text, /on red, as another chat left it\./);
    assert.match(text, /It has 1 change not committed\./);
    assert.equal(last()[0]!.session, B);
    assert.equal(worktrees.note(B, false), null);
    assert.match(worktrees.note(A, false)!, /^Another chat went on with \S+\/red-\w+\. Before you change anything there again, call chat\.open_worktree with continue: "red"\.$/);
    world.working.add(B);
    assert.match(await refused(A, { name: "red" }), /Another chat is working in/);
    world.working.clear();
    await open(A, { name: "red" });
    assert.equal(worktrees.note(A, false), null);
    assert.equal(worktrees.note(C, true), null);
  });

  test("a chat whose harness starts with no memory is told where its changes are", async (t) => {
    const { worktrees, folder, open } = workspace(t);
    await open(A, { name: "red" });
    assert.match(worktrees.note(A, true)!, new RegExp(`^This chat makes its change on red in ${folder("red")}\\. Ports \\d+ to \\d+`));
  });

  test("a branch comes in a folder that is on it, also when the one named after it moved on to another", async (t) => {
    const { folder, open, last } = workspace(t);
    await open(A, { name: "red" });
    commit(folder("red"), "red", { "page.txt": "red\n" });
    git(folder("red"), "switch", "-qc", "green");
    assert.match(await open(A, { name: "red" }), /on green, as this chat left it/);
    assert.match(await open(A, { continue: "red" }), /on red, a branch that existed already/);
    assert.deepEqual(last().map(({ branch }) => branch).sort(), ["green", "red"]);
  });

  test("a branch whose folder was deleted by hand comes back in a new one", async (t) => {
    const { folder, open } = workspace(t);
    await open(A, { name: "red" });
    commit(folder("red"), "red", { "page.txt": "red\n" });
    rmSync(folder("red"), { recursive: true });
    assert.match(await open(A, { continue: "red" }), /on red, a branch that existed already/);
    assert.equal(readFileSync(join(folder("red"), "page.txt"), "utf8"), "red\n");
  });

  test("a branch checked out in the shared folder moves out when it is clean, and stays when it is not", async (t) => {
    const { shop, folder, open, refused } = workspace(t);
    git(shop, "switch", "-qc", "feature");
    const head = commit(shop, "feature", { "feature.txt": "1" });
    put(shop, { "page.txt": "dirty\n" });
    assert.match(await refused(A, { continue: "feature" }), /feature is checked out in the shared folder \S+ with 1 file not committed\. Commit there/);
    git(shop, "commit", "-qam", "all of it");
    const text = await open(A, { continue: "feature" });
    assert.match(text, /feature was checked out in the shared folder, which is back on main\./);
    assert.equal(git(shop, "branch", "--show-current"), "main");
    assert.equal(git(folder("feature"), "rev-parse", "HEAD~1"), head);
  });

  test("worktrees that a harness keeps inside the repository are no unsaved work of the shared folder", async (t) => {
    const { shop, open, refused } = workspace(t);
    git(shop, "switch", "-qc", "feature");
    git(shop, "worktree", "add", "-q", "-b", "spring", ".claude/worktrees/spring");
    assert.equal(git(shop, "status", "--porcelain"), "?? .claude/");
    assert.doesNotMatch(await open(A, { name: "red" }), /not committed/);
    put(shop, { ".claude/notes.md": "x" });
    assert.match(await refused(A, { continue: "feature" }), /with 1 file not committed/);
    rmSync(join(shop, ".claude/notes.md"));
    assert.match(await open(A, { continue: "feature" }), /which is back on main\./);
  });

  test("a branch that is only on the remote comes with its newest commits, and so does one that others pushed to", async (t) => {
    const { folder, open, elsewhere } = workspace(t);
    const there = elsewhere();
    git(there, "switch", "-qc", "theirs");
    commit(there, "one", { "one.txt": "1" });
    git(there, "push", "-qu", "origin", "theirs");
    assert.match(await open(A, { continue: "theirs" }), /on theirs, a branch that existed already\./);
    for (const [chat, name, left] of [[A, "two", "this"], [B, "again", "another"]] as const) {
      const newest = commit(there, name, { [`${name}.txt`]: "1" });
      git(there, "push", "-q");
      assert.match(await open(chat, { continue: "theirs" }), new RegExp(`as ${left} chat left it\\.[^]*It now has 1 newer commit from origin/theirs\\.`));
      assert.equal(git(folder("theirs"), "rev-parse", "HEAD"), newest);
    }
    commit(folder("theirs"), "mine", { "mine.txt": "3" });
    commit(there, "three", { "three.txt": "3" });
    git(there, "push", "-q");
    assert.match(await open(A, { continue: "theirs" }), /origin\/theirs has 1 commit that this branch lacks\./);
  });

  test("a pull request is found by its number or address, and one from a fork as a copy", async (t) => {
    const { folder, open, refused, elsewhere, origin } = workspace(t);
    const there = elsewhere();
    git(there, "switch", "-qc", "theirs");
    const head = commit(there, "one", { "one.txt": "1" });
    git(there, "push", "-q", "origin", "theirs", "HEAD:refs/pull/12/head");
    git(there, "switch", "-qc", "fork", "main");
    const forked = commit(there, "forked", { "forked.txt": "1" });
    git(there, "push", "-q", "origin", "HEAD:refs/pull/13/head");
    assert.match(await open(A, { continue: "#12" }), /on theirs, a branch that existed already/);
    assert.equal(git(folder("theirs"), "rev-parse", "HEAD"), head);
    assert.match(await open(A, { continue: "https://github.com/o/shop/pull/12" }), /as this chat left it/);
    assert.match(await open(A, { continue: 13 }), /The branch of #13 is in a fork or gone, so this is a copy of its commits\./);
    assert.equal(git(folder("pr-13"), "rev-parse", "HEAD"), forked);
    assert.match(await refused(A, { continue: "#14" }), /has no pull request #14\./);
    assert.ok(existsSync(origin));
  });

  test("the main branch stays in the shared folder, and an unknown one is said to be missing", async (t) => {
    const { open, refused, shop } = workspace(t);
    await open(A, { name: "red" });
    assert.match(await refused(A, { continue: "main" }), /main is the main branch, which stays in the shared folder\./);
    assert.match(await refused(B, { continue: "nope" }), /There is no branch nope\.\nOther worktrees of shop:\n- red: another chat used it just now/);
    git(shop, "worktree", "add", "-q", "-b", "own", join(shop, "..", "own"));
    assert.match(await refused(A, { continue: "own" }), /own is checked out in \S+own, a worktree that open_worktree did not make\./);
  });

  test("a renamed branch keeps its worktree, its ports and its id", async (t) => {
    const { folder, open, last } = workspace(t);
    const first = await open(A, { name: "red" });
    const { id } = last()[0]!;
    git(folder("red"), "branch", "-m", "crimson");
    assert.match(await open(B, { continue: "crimson" }), /on crimson, as another chat left it/);
    assert.match(await open(B, { continue: "red" }), /on crimson, as this chat left it[^]*There is no branch red any more\. This is the folder that was made for it\./);
    assert.deepEqual([last()[0]!.id, last()[0]!.branch, last()[0]!.name], [id, "crimson", "red"]);
    assert.ok(first.includes(`Ports ${readRecord(linkedGitDir(folder("red"))!)!.port} `));
  });
});

describe("what the Desk hears", () => {
  test("each worktree with its state after every turn, only when that is news, and all of it after a restart", async (t) => {
    const { world, worktrees, start, folder, open, last } = workspace(t);
    await open(A, { name: "red" });
    assert.deepEqual(last().map(({ id: _id, usedAt: _usedAt, ...said }) => said), [{ repo: "shop", name: "red", branch: "red", session: A, changes: 0, preview: null }]);
    commit(folder("red"), "red", { "page.txt": "red\n" });
    put(folder("red"), { "page.txt": "redder\n", "new.txt": "x" });
    const preview = { url: "https://draft.sprites.app/", at: 5, until: 6 };
    world.previews.set(folder("red"), preview);
    const looking = worktrees.settled(A);
    assert.equal(worktrees.busy(), true, "the machine may not sleep before the Desk has heard");
    await looking;
    assert.deepEqual([worktrees.busy(), world.busy], [false, [false]]);
    assert.deepEqual([last()[0]!.changes, last()[0]!.preview], [2, preview]);
    const told = world.reports.length;
    await worktrees.settled(A);
    await worktrees.settled(C);
    assert.equal(world.reports.length, told);
    await start().tell(true);
    assert.deepEqual(last(), world.reports.at(-2));
  });
});

describe("removing", () => {
  const merged = async (w: ReturnType<typeof workspace>, name: string) => {
    const head = commit(w.folder(name), name, { [`${name}.txt`]: "1" });
    git(w.folder(name), "push", "-q", "origin", name, `HEAD:refs/pull/7/head`);
    w.world.pulls.set(name, { number: 7, head, closedAt: w.world.now + 1000 });
    git(w.shop, "config", "remote.origin.url", "https://github.com/o/shop.git");
    git(w.shop, "config", `url.${w.origin}.insteadOf`, "https://github.com/o/shop.git");
    w.world.now += 60_000;
  };

  test("a worktree goes with its branch, preview and programs once its pull request is over", async (t) => {
    const w = workspace(t);
    await w.open(A, { name: "red" });
    await w.open(B, { name: "blue" });
    await merged(w, "red");
    w.world.previews.set(w.folder("red"), { url: "https://x.sprites.app/", at: 1, until: 2 });
    w.world.working.add(A);
    await w.worktrees.clean();
    assert.ok(existsSync(w.folder("red")), "its chat is at work");
    w.world.working.clear();
    await w.worktrees.clean();
    assert.ok(!existsSync(w.folder("red")));
    assert.ok(existsSync(w.folder("blue")));
    assert.deepEqual(w.world.log, ["ended programs in red", "stopped the preview of red"]);
    assert.equal(git(w.shop, "branch", "--list", "red"), "");
    assert.deepEqual(w.last().map(({ name }) => name), ["blue"]);
    assert.equal(w.worktrees.note(A, true), null);
    assert.match(await w.open(A, { name: "red-2" }), /Ports 10000 to 10009/);
  });

  test("nothing that would be lost is removed by itself", async (t) => {
    const w = workspace(t);
    await w.open(A, { name: "red" });
    await merged(w, "red");
    const stays = async (why: string) => {
      await w.worktrees.clean();
      assert.ok(existsSync(w.folder("red")), why);
    };
    put(w.folder("red"), { "unsaved.txt": "x" });
    await stays("a new file");
    git(w.shop, "config", "status.showUntrackedFiles", "no");
    await stays("a new file that git is set to say nothing of");
    git(w.shop, "config", "--unset", "status.showUntrackedFiles");
    w.world.statusFails = true;
    await stays("git could not say what is new in it");
    w.world.statusFails = false;
    rmSync(join(w.folder("red"), "unsaved.txt"));
    put(w.shop, { ".env": "KEY=1" });
    put(w.folder("red"), { ".env": "KEY=2" });
    await stays("a key that the shared folder has otherwise");
    put(w.folder("red"), { ".env": "KEY=1" });
    const { head } = w.world.pulls.get("red")!;
    commit(w.folder("red"), "after the merge", { "more.txt": "1" });
    await stays("a commit the pull request lacks");
    git(w.folder("red"), "reset", "-q", "--hard", head);
    w.world.services = ["shop"];
    await stays("a service runs from it");
    w.world.services = [];
    w.world.pulls.set("red", { ...w.world.pulls.get("red")!, closedAt: 1 });
    await stays("the pull request closed before the chat asked for it");
    w.world.pulls.set("red", { ...w.world.pulls.get("red")!, closedAt: null });
    await stays("the pull request is open");
    assert.deepEqual(w.world.log, []);
  });

  test("one with nothing that main lacks goes after a day unused, any other after two weeks, and its branch stays", async (t) => {
    const w = workspace(t);
    for (const name of ["red", "empty", "merged"]) await w.open(A, { name });
    commit(w.folder("red"), "red", { "page.txt": "red\n" });
    commit(w.folder("merged"), "merged", { "merged.txt": "1" });
    git(w.shop, "merge", "-q", "merged");
    const past = (Date.now() - 1000) / 1000;
    for (const name of ["red", "empty", "merged"]) for (const file of ["index", "HEAD", "logs/HEAD"]) utimesSync(join(linkedGitDir(w.folder(name))!, file), past, past);
    const left = async (hours: number) => {
      w.world.now = Date.now() + hours * 60 * 60_000;
      await w.worktrees.clean();
      return ["red", "empty", "merged"].filter((name) => existsSync(w.folder(name)));
    };
    assert.deepEqual(await left(23), ["red", "empty", "merged"]);
    assert.deepEqual(await left(25), ["red"]);
    assert.deepEqual(await left(13 * 24), ["red"]);
    assert.deepEqual(await left(15 * 24), []);
    assert.equal(git(w.shop, "branch", "--format=%(refname:short)"), "main\nred");
    assert.ok(!existsSync(join(w.work, ".worktrees", "shop")));
  });

  test("the one a chat uses last stays while the chat goes on, though git sees nothing of that", async (t) => {
    const w = workspace(t);
    for (const name of ["old", "red"]) {
      await w.open(A, { name });
      w.world.now += 60_000;
    }
    for (let day = 0; day < 3; day++) {
      w.world.now += 0.9 * DAY;
      await w.worktrees.settled(A);
    }
    assert.deepEqual(w.last().map(({ name }) => name), ["red"]);
    w.world.now += DAY;
    await w.worktrees.settled(B);
    assert.deepEqual(w.last(), []);
  });

  test("a branch goes only when the main branch or the remote has all of it", async (t) => {
    const w = workspace(t);
    await w.open(A, { name: "pushed" });
    commit(w.folder("pushed"), "pushed", { "pushed.txt": "1" });
    git(w.folder("pushed"), "push", "-q", "origin", "pushed");
    await w.open(A, { name: "base" });
    commit(w.folder("base"), "base", { "base.txt": "1" });
    await w.open(B, { name: "on-top", from: "base" });
    for (const { id } of w.last()) await w.worktrees.remove(id);
    assert.equal(git(w.shop, "branch", "--format=%(refname:short)"), "base\nmain\non-top");
  });

  test("a key that is only in a worktree goes to the shared folder, and stays where that would list it as new", async (t) => {
    const w = workspace(t);
    commit(w.shop, "ignore no keys", { ".gitignore": "node_modules/\n" });
    git(w.shop, "push", "-q", "origin", "main");
    await w.open(A, { name: "red" });
    commit(w.folder("red"), "ignore keys", { ".gitignore": ".env\n" });
    put(w.folder("red"), { ".env": "KEY=1" });
    w.world.now += 30 * DAY;
    await w.worktrees.clean();
    assert.deepEqual([w.last().map(({ changes }) => changes), git(w.shop, "status", "--porcelain")], [[1], ""]);
    git(w.shop, "merge", "-q", "red");
    await w.worktrees.clean();
    assert.deepEqual([w.last(), readFileSync(join(w.shop, ".env"), "utf8")], [[], "KEY=1"]);
  });

  test("a repository inside a worktree keeps it while that has commits of its own", async (t) => {
    const w = workspace(t);
    git(w.root, "clone", "-q", "--bare", w.origin, join(w.root, "lib.git"));
    const local = ["-c", "protocol.file.allow=always"];
    git(w.shop, ...local, "submodule", "add", "-q", join(w.root, "lib.git"), "lib");
    git(w.shop, "commit", "-qm", "with lib");
    git(w.shop, "push", "-q", "origin", "main");
    for (const name of ["as-it-came", "red", "blue", "by-accident"]) await w.open(A, { name });
    for (const name of ["as-it-came", "red", "blue"]) git(w.folder(name), ...local, "submodule", "update", "-q", "--init");
    for (const name of ["red", "blue"]) commit(join(w.folder(name), "lib"), "only here", { "lib.txt": "1" });
    git(w.folder("red"), "commit", "-qam", "use the new lib");
    const inner = join(w.folder("by-accident"), "inner");
    mkdirSync(inner);
    git(inner, "init", "-q");
    commit(inner, "only here", { "a.txt": "1" });
    git(w.folder("by-accident"), "add", "inner");
    git(w.folder("by-accident"), "commit", "-qm", "with inner");
    w.world.now += 30 * DAY;
    await w.worktrees.clean();
    assert.deepEqual(w.last().map(({ name, changes }) => [name, changes]).sort(), [["blue", 1], ["by-accident", 1], ["red", 1]]);
    assert.deepEqual(w.world.log, ["ended programs in as-it-came"]);
  });

  test("a locked worktree stays until the owner deletes it", async (t) => {
    const w = workspace(t);
    await w.open(A, { name: "red" });
    const folder = w.folder("red");
    git(w.shop, "worktree", "lock", folder);
    w.world.now += 30 * DAY;
    await w.worktrees.clean();
    assert.deepEqual([existsSync(folder), w.world.log], [true, []]);
    await w.worktrees.remove(w.last()[0]!.id);
    assert.ok(!existsSync(folder));
  });

  test("a key that cannot be read keeps its worktree, with its programs, until the owner deletes it", async (t) => {
    const w = workspace(t);
    await w.open(A, { name: "red" });
    const folder = w.folder("red");
    put(folder, { ".env.root": "KEY=1", ".env.staging": "KEY=2" });
    chmodSync(join(folder, ".env.root"), 0o000);
    w.world.now += 30 * DAY;
    await w.worktrees.clean();
    assert.deepEqual([existsSync(folder), w.world.log], [true, []]);
    await w.worktrees.remove(w.last()[0]!.id);
    assert.deepEqual([existsSync(folder), readFileSync(join(w.shop, ".env.staging"), "utf8")], [false, "KEY=2"]);
  });

  test("commits that are on no branch get one before their worktree goes", async (t) => {
    const w = workspace(t);
    await w.open(A, { name: "red" });
    const folder = w.folder("red");
    git(folder, "switch", "-q", "--detach");
    const head = commit(folder, "red", { "page.txt": "red\n" });
    await w.worktrees.remove(w.last()[0]!.id);
    assert.ok(!existsSync(folder));
    assert.equal(git(w.shop, "for-each-ref", "--format=%(refname:short)", "--points-at", head, "refs/heads"), basename(folder));
  });

  test("one whose repository is gone is let go of", async (t) => {
    const w = workspace(t);
    await w.open(A, { name: "red" });
    w.world.previews.set(w.folder("red"), null);
    rmSync(w.shop, { recursive: true });
    await w.worktrees.clean();
    assert.deepEqual([w.last(), w.world.log], [[], ["stopped the preview of red"]]);
  });

  test("a folder that is gone does not come back, so no chat finds another's work where its own was", async (t) => {
    const w = workspace(t);
    await w.open(A, { name: "red" });
    const first = w.folder("red");
    await w.worktrees.remove(w.last()[0]!.id);
    await w.open(B, { name: "red" });
    assert.notEqual(w.folder("red"), first);
    assert.ok(!existsSync(first));
  });

  test("the owner's delete takes unsaved work too, but keeps commits on their branch and keys in the shared folder", async (t) => {
    const w = workspace(t);
    await w.open(A, { name: "red" });
    commit(w.folder("red"), "red", { "page.txt": "red\n" });
    put(w.shop, { ".env.local": "SHARED=1" });
    put(w.folder("red"), { "page.txt": "unsaved\n", ".env": "KEY=1", ".env.local": "SHARED=2" });
    const { id } = w.last()[0]!;
    w.world.services = ["shop-red"];
    w.world.working.add(A);
    await w.worktrees.remove(id);
    assert.ok(existsSync(w.folder("red")), "its chat is at work");
    assert.deepEqual([w.last().length, w.world.removals.at(-1)], [1, id], "the Desk hears that it stays");
    w.world.working.clear();
    await w.worktrees.remove(id);
    assert.ok(!existsSync(w.folder("red")));
    assert.deepEqual(w.world.log, ["ended the service shop-red", "ended programs in red"]);
    assert.equal(git(w.shop, "log", "-1", "--format=%s", "red"), "red");
    assert.deepEqual([".env", ".env.local"].map((file) => readFileSync(join(w.shop, file), "utf8")), ["KEY=1", "SHARED=1"]);
    assert.deepEqual(w.last(), []);
    const told = w.world.reports.length;
    await w.worktrees.remove(id);
    assert.equal(w.world.reports.length, told + 1, "a Desk that asks again hears that it is gone");
    assert.equal(w.world.removals.at(-1), id);
  });
});

test("the repository on GitHub is read from any form of its address", () => {
  for (const url of ["https://github.com/o/shop.git", "https://token@github.com/o/shop", "bucky://github.com/o/shop.git", "git@github.com:o/shop.git", "ssh://git@github.com/o/shop.git"]) assert.equal(slugOf(url), "o/shop", url);
  for (const url of ["https://gitlab.com/o/shop.git", "/home/sprite/shop.git", ""]) assert.equal(slugOf(url), null, url);
});

test("a service belongs to a folder it names, not to one whose name begins alike", () => {
  const service = (argv: string) => ({ process: { argv: ["/bin/bash", "-lc", argv] } });
  const listed = JSON.stringify({ services: { http: service("/home/sprite/.agents/box/run"), one: service("cd /w/shop/fix && npm start"), two: service("cd /w/shop/fix-2 && npm start"), three: { ...service("npm start"), dir: "/w/shop/fix" } } });
  assert.deepEqual(servicesIn(listed, "/w/shop/fix"), ["one", "three"]);
  assert.deepEqual(servicesIn("{}", "/w/shop/fix"), []);
});

test("a worktree's drafts are those made in its folder or an app below it, the newest first", (t) => {
  const agents = mkdtempSync(join(tmpdir(), "drafts-"));
  t.after(() => rmSync(agents, { recursive: true, force: true }));
  const state = new StateDir(join(agents, "preview"));
  const draft = (key: string, folder: string | undefined, hour: number, pr: number | null = null) =>
    state.write((pr === null ? `draft-${key.repeat(12)}` : `site-pr-${pr}`) as ServiceName, { repo: key.repeat(12), pr, target: "web", head: "h", port: 4100, url: `https://${key}.sprites.app/`, booted_at: new Date(hour * 3_600_000).toISOString(), ...(folder ? { folder } : {}) });
  draft("a", "/w/shop/fix", 1);
  draft("b", "/w/shop/fix/apps/web", 3);
  draft("c", "/w/shop/fix-2", 4);
  draft("d", undefined, 5);
  draft("e", "/w/shop/fix", 6, 7);
  assert.deepEqual(draftsIn(agents, "/w/shop/fix").map(({ url }) => url), ["https://b.sprites.app/", "https://a.sprites.app/"]);
  assert.deepEqual(draftsIn(join(agents, "none"), "/w/shop/fix"), []);
});

test("the newest pull request of a branch comes from GitHub through the gateway", async (t) => {
  const asked: string[] = [];
  let pulls: object[] = [{ number: 7, head: { sha: "abc" }, closed_at: "2026-12-25T00:00:00Z" }];
  const server = createServer((req, res) => {
    asked.push(`${req.headers.authorization} ${req.url}`);
    if (req.url!.includes("/private/")) return void res.writeHead(403).end("{}");
    res.end(JSON.stringify(pulls));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const gateway = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  assert.deepEqual(await newestPull(gateway, "bot", "o/shop", "fix/header"), { number: 7, head: "abc", closedAt: Date.UTC(2026, 11, 25) });
  assert.deepEqual(asked, ["Bearer bot /github/api/repos/o/shop/pulls?state=all&head=o%3Afix%2Fheader&per_page=1"]);
  pulls = [{ number: 8, head: { sha: "def" }, closed_at: null }];
  assert.equal((await newestPull(gateway, "bot", "o/shop", "x"))!.closedAt, null);
  pulls = [];
  assert.equal(await newestPull(gateway, "bot", "o/shop", "x"), null);
  await assert.rejects(newestPull(gateway, "bot", "o/private/", "x"), /HTTP 403/);
});
