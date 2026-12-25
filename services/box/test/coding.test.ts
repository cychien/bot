import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { publish } from "../../../abilities/coding/scripts/pull.ts";
import { catalog, installOf } from "../../chat/src/abilities.ts";
import { claudeArgs, codexOverrides } from "../src/home.ts";
import { withSkillCommand } from "../src/manual.ts";
import { ConfigSync, syncPaths } from "../src/sync.ts";
import { pullClosed } from "../src/preview/cleanup.ts";
import { install as installRuntime } from "../src/runtime/artifacts.ts";

const coding = catalog().get("coding")!;
const checkout = join(import.meta.dirname, "../../..");
const repo = "owner/site";
const api = "/github/api/repos/" + repo;

test("the installed package ships from both harnesses without changing the user's tools", async t => {
  const home = mkdtempSync(join(tmpdir(), "coding-"));
  const paths = syncPaths(home, join(home, ".agents/box"));
  const codingDir = join(paths.home.root, "abilities/coding");
  const publisher = "../../../scripts/release-runtime.mjs";
  const { packBox } = await import(publisher);
  const packed = packBox("b".repeat(40));
  const main = await installRuntime(join(home, "runtime"), "box", packed.pin, () => Promise.resolve(new Response(packed.bytes)));
  const { preparePackages } = await import(join(main, "../abilities.ts"));
  const packages = preparePackages();
  const oldCheckout = join(home, ".agents/skit/source");
  mkdirSync(join(oldCheckout, "abilities/coding"), { recursive: true });
  writeFileSync(join(oldCheckout, "abilities/coding/ability.json"), '{"version":"3.0.0"}');
  const own = join(paths.home.skills, "bug-fix");
  mkdirSync(own, { recursive: true });
  writeFileSync(join(own, "SKILL.md"), "mine");
  const calls: string[][] = [];
  const skitState = join(home, "state.json");
  writeFileSync(skitState, JSON.stringify({ source: "user", selections: ["notes"], instructions_on: true }));
  const host = { checkout: oldCheckout, packages, skitState, skit: ["skit"], run: async (argv: string[], cwd: string) => {
    assert.equal(cwd, join(packages, "abilities/coding"));
    calls.push(argv);
    return { code: 0, output: "" };
  } };
  const install = async (rev: number, review?: string) => {
    const bundle = { rev, profile: { name: "Test" }, skills: [], instructions: review ? coding.instructions : "", abilities: review ? [installOf(coding, { review })] : [] };
    const reports: unknown[] = [];
    const sync = new ConfigSync(paths, { url: new URL("https://chat.example"), token: "bot" }, r => reports.push(r), () => {}, async () => Response.json(bundle), host);
    sync.need(rev);
    while (sync.busy()) await new Promise(r => setTimeout(r, 1));
    assert.deepEqual(reports, [{ t: "synced", rev, ok: true, detail: null }]);
    assert.equal(JSON.parse(readFileSync(paths.manifest, "utf8")).rev, rev);
    for (const args of [claudeArgs(paths.home), codexOverrides(paths.home)]) {
      assert.equal(args.join(" ").includes("~/.agents/abilities/coding/package/skills"), !!review);
    }
    for (const harness of ["claude", "codex"] as const) {
      const source = join(codingDir, "package/skills/feature/SKILL.md");
      assert.equal(withSkillCommand("/feature add pricing", paths.home, harness), review ? `Follow the skill in ${source} for this: add pricing` : "/feature add pricing");
      assert.equal(withSkillCommand("/bug-fix", paths.home, harness), harness === "codex" ? "$bug-fix" : "/bug-fix");
      assert.equal(withSkillCommand("/blast-radius", paths.home, harness), "/blast-radius");
      assert.equal(withSkillCommand("/follow-up", paths.home, harness), "/follow-up");
      assert.equal(withSkillCommand("/setup", paths.home, harness), "/setup");
    }
    for (const dir of [paths.home.manual, paths.home.skills, paths.claudeSkills]) {
      assert.ok(!existsSync(join(dir, "feature")));
      assert.ok(!existsSync(join(dir, "blast-radius")));
    }
    assert.equal(readFileSync(join(own, "SKILL.md"), "utf8"), "mine");
  };
  await install(1, "visible");
  const pkg = join(codingDir, "package");
  assert.match(readFileSync(join(pkg, "skills/blast-radius/SKILL.md"), "utf8"), /impact/);
  assert.deepEqual(calls, [["python3", "gh.py", "uninstall"]]);

  const shared = join(home, "site");
  let dir = shared;
  mkdirSync(dir);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", env: { ...process.env, HOME: home } }).trim();
  const remote = join(home, "remote.git");
  git("init", "-q", "--bare", remote);
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  git("remote", "add", "origin", "https://github.com/owner/site.git");
  git("config", `url.${remote}.insteadOf`, "https://github.com/owner/site.git");
  mkdirSync(join(dir, ".preview"));
  writeFileSync(join(dir, ".preview/app.json"), JSON.stringify({ version: 2, targets: [{ name: "web", boot: { serve: "npm start" }, sign_in_path: "/demo" }] }));
  git("add", ".");
  git("commit", "-qm", "Base");
  git("push", "-q", "origin", "HEAD:main");
  dir = join(home, "topic");
  execFileSync("git", ["worktree", "add", "-q", "-b", "topic", dir], { cwd: shared });
  writeFileSync(join(dir, "fix.ts"), "export const value = 2;");
  git("add", ".");
  git("commit", "-qm", "Change");
  let head = git("rev-parse", "HEAD");
  const description = join(home, "body.md");
  writeFileSync(description, "Tests passed.");
  let body = "";
  let closed = false;
  let armed = false;
  let callsToMerge = 0;
  let breaks = 0;
  let base = "main";
  let pushed = head;
  let parent: number | undefined;
  let disabled = false;
  assert.ok(existsSync(join(pkg, "skills/follow-up/SKILL.md")));
  const pull = () => ({ number: 12, user: { type: "Bot" }, draft: false, state: closed ? "closed" : "open", base: { ref: base }, additions: 9, deletions: 14, head: { sha: pushed, repo: { full_name: repo } }, labels: [], body, auto_merge: armed ? {} : null });
  const server = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, "Bearer bot");
    const url = new URL(req.url!, "http://localhost");
    let raw = "";
    for await (const part of req) raw += part;
    const data = raw ? JSON.parse(raw) : null;
    const reply = (value: unknown) => res.end(JSON.stringify(value));
    if (url.pathname === api || req.method !== "GET") assert.equal(req.headers["user-agent"], "bucky-coding");
    if (url.pathname === api) return reply({ default_branch: "main" });
    if (url.pathname === api + "/pulls" && req.method === "GET") {
      if (url.searchParams.get("head") === "owner:parent") return reply([{ ...pull(), number: 11, body: "<!-- bucky:coding auto -->" }]);
      assert.equal(url.searchParams.get("head"), "owner:topic");
      return reply(body ? [pull()] : []);
    }
    if (url.pathname === api + "/pulls/12" && req.method === "GET") return reply(pull());
    if (req.method === "PATCH" || url.pathname === api + "/pulls") {
      assert.equal(git("--git-dir", remote, "rev-parse", "topic"), head);
      pushed = head;
      if (breaks-- > 0) return req.socket.destroy();
      base = data.base ?? base;
      body = data.body;
      return reply(pull());
    }
    assert.equal(url.pathname, "/github/auto-merge");
    if (req.method === "GET") return reply({ unattended: false });
    if (data.action === "revise") {
      assert.equal(data.head, pushed);
      disabled = true;
      armed = false;
      return reply({ state: "revising" });
    }
    assert.equal(data.head, head);
    assert.equal(data.repo, repo);
    const policy = join(checkout, "skills/shared/land/scripts");
    const key = execFileSync("python3", ["-c", "import sys; from land_lib.policy import request_key; print(request_key(sys.stdin.read(), frozenset()))"], { cwd: policy, input: body, encoding: "utf8" });
    assert.equal(data.key, key.trim());
    callsToMerge++;
    parent = data.parent;
    return reply({ state: parent ? "stacked" : data.review ? "review" : "armed" });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const gateway = new URL("http://127.0.0.1:" + address.port);
  const env = { ...process.env, HOME: home, BOT_TOKEN: "bot", BOT_GATEWAY_URL: gateway.href };
  const cli = async function (this: { cwd?: string; env?: object } | void, ...args: string[]) {
    return JSON.parse((await promisify(execFile)(process.execPath, [join(pkg, "scripts/pull.ts"), "--title", "Change", "--body-file", description, ...args], { cwd: this?.cwd ?? dir, env: { ...env, ...this?.env } })).stdout);
  };
  assert.equal((await cli()).state, "armed");
  execFileSync("git", ["switch", "-qc", "loose"], { cwd: shared });
  await assert.rejects(cli.call({ cwd: shared }), /is the repository's shared folder\. Call chat\.open_worktree with this repo and continue "loose"/);
  execFileSync("git", ["switch", "-q", "main"], { cwd: shared });
  git("remote", "set-url", "origin", "bucky://github.com/owner/site.git");
  git("config", "--add", `url.${remote}.insteadOf`, "bucky://github.com/owner/site.git");
  assert.ok(body.includes("<!-- bucky:coding auto -->"));
  await install(2, "none");
  const automatic = await cli("--page", "/pricing");
  assert.equal(automatic.state, "armed");
  assert.equal(automatic.show_card.data.additions, 9);
  assert.equal(automatic.show_card.data.deletions, 14);
  assert.ok(body.includes("<!-- bucky:coding auto -->"));
  armed = true;
  await install(3, "all");
  writeFileSync(join(dir, "fix.ts"), "export const value = 3;");
  git("commit", "-qam", "Follow up");
  head = git("rev-parse", "HEAD");
  await assert.rejects(cli("--expected-head", "a".repeat(40)), /published head changed/);
  const waiting = await cli("--expected-head", pushed);
  assert.equal(disabled, true);
  assert.equal(waiting.state, "review");
  assert.equal(waiting.show_card.data.head, head);
  assert.ok(!waiting.show_card.data.preview);
  for (const [value, times] of [[4, 1], [5, 2]] as const) {
    writeFileSync(join(dir, "fix.ts"), `export const value = ${value};`);
    git("commit", "-qam", "Lose the connection after the push");
    head = git("rev-parse", "HEAD");
    const expected = pushed;
    breaks = times;
    if (times === 2) await assert.rejects(cli("--expected-head", expected), /could not be reached\. Run this again/);
    assert.equal((await cli("--expected-head", expected)).show_card.data.head, head);
  }
  await install(4, "visible");
  assert.equal((await cli()).state, "review");

  const cwd = process.cwd();
  const original = process.env;
  try {
    process.chdir(dir);
    process.env = env;
    const options = { title: "Change", body: "Tests passed.", page: "/pricing" };
    const origin = "https://site-pr-12--bot-site--default--example.sprites.app/";
    const visual = await publish(options, "visible", () => ({
      up: async request => {
        assert.equal(request.slug, repo);
        assert.equal(request.source.head, head);
        assert.equal(request.only, "web");
        return { head, url: origin, ready_ms: 20, targets: [{ name: "web", public: true, url: origin, service: "site-pr-12", waiting: [] }] };
      },
    }));
    assert.ok("show_card" in visual);
    assert.equal(visual.show_card?.data.preview, origin + "demo?next=/pricing");
    assert.equal(visual.state, "review");
    await assert.rejects(publish(options, "visible", () => ({ up: async () => ({ failed: { stage: "boot", target: "web", summary: "failed", log: [] } }) })), /preview failed/);
    await assert.rejects(cli(), /Include --page/);
    assert.equal(callsToMerge, 7);
    assert.equal(await pullClosed(gateway, "bot", repo, 12), false);
    closed = true;
    assert.equal(await pullClosed(gateway, "bot", repo, 12), true);
  } finally {
    process.env = original;
    process.chdir(cwd);
  }
  await install(5, "none");
  body = "";
  closed = false;
  mkdirSync(join(dir, ".github/workflows"), { recursive: true });
  writeFileSync(join(dir, ".github/workflows/build.yml"), "name: CI");
  git("add", ".");
  git("commit", "-qm", "Workflow");
  head = git("rev-parse", "HEAD");
  const proxied = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "test.proxy", GIT_CONFIG_VALUE_0: "bucky://github.com/" };
  assert.equal((await cli.call({ env: proxied })).state, "review");
  assert.equal(git("rev-parse", "origin/topic"), head, "a push through the proxy counts as pushed");
  assert.ok(body.includes("<!-- bucky:coding review -->"));
  body = "";
  git("push", "-q", "origin", "HEAD~1:refs/heads/parent");
  assert.equal((await cli("--base", "parent")).state, "stacked");
  assert.equal(base, "parent");
  assert.equal(parent, 11);
  assert.equal((await cli()).state, "stacked");
  await assert.rejects(cli("--base", "main"), /base branch/);
  await install(6);
  assert.ok(!existsSync(pkg) && !existsSync(join(codingDir, "config.json")));
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.at(-1), ["python3", "scripts/machine_previews.py", "--remove"]);
});

test("a PR of a session the owner left with /auto skips their review setting, but not the repository's own", async t => {
  const home = mkdtempSync(join(tmpdir(), "coding-auto-"));
  const shared = join(home, "shared");
  const dir = join(home, "site");
  const remote = join(home, "remote.git");
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  const commit = (file: string, text: string) => {
    mkdirSync(join(dir, file, ".."), { recursive: true });
    writeFileSync(join(dir, file), text);
    git("add", ".");
    git("commit", "-qm", text);
    return git("rev-parse", "HEAD");
  };
  execFileSync("git", ["init", "-q", "--bare", remote]);
  execFileSync("git", ["init", "-q", "-b", "main", shared]);
  execFileSync("git", ["-C", shared, "worktree", "add", "-q", "--orphan", "-b", "topic", dir]);
  git("remote", "add", "origin", `https://github.com/${repo}.git`);
  git("config", `url.${remote}.insteadOf`, `https://github.com/${repo}.git`);
  commit("page.ts", "one");
  git("push", "-q", "origin", "HEAD:main");
  commit("page.ts", "two");

  let pr: { body: string; auto_merge: object | null } | null = null;
  let asked: string[] = [];
  let posts: Record<string, unknown>[] = [];
  const remoteHead = () => git("--git-dir", remote, "rev-parse", "topic");
  const pull = () => ({ number: 12, user: { type: "Bot" }, draft: false, state: "open", base: { ref: "main" }, labels: [], head: { sha: remoteHead(), repo: { full_name: repo } }, ...pr });
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://localhost");
    let raw = "";
    for await (const part of req) raw += part;
    const data = raw ? JSON.parse(raw) : null;
    const answer = () => {
      if (url.pathname === api) return { default_branch: "main" };
      if (url.pathname === "/github/auto-merge" && req.method === "GET") {
        asked.push(url.search);
        return { unattended: url.searchParams.get("session") === "left" };
      }
      if (url.pathname === "/github/auto-merge") {
        posts.push(data);
        pr!.auto_merge = data.review || data.action ? null : {};
        return { state: data.review ? "review" : "armed" };
      }
      if (req.method !== "GET") pr = { auto_merge: pr?.auto_merge ?? null, body: data.body };
      return url.pathname === api + "/pulls" && req.method === "GET" ? (pr ? [pull()] : []) : pull();
    };
    res.end(JSON.stringify(answer()));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const cwd = process.cwd();
  const env = process.env;
  t.after(() => {
    process.chdir(cwd);
    process.env = env;
  });
  process.chdir(dir);
  const publishing = (session: string, setting: "visible" | "none", options: { page?: string; review?: boolean } = {}) => {
    process.env = { ...env, BOT_TOKEN: "bot", BOT_GATEWAY_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}`, BUCKY_SESSION: session };
    [asked, posts] = [[], []];
    return publish({ title: "Change", body: "Tests passed.", ...options }, setting, () => ({ up: async () => assert.fail("no preview") }));
  };

  assert.equal((await publishing("left", "visible", { page: "/pricing" })).state, "armed");
  assert.deepEqual(asked, [`?${new URLSearchParams({ repo, session: "left" })}`]);
  assert.deepEqual([posts[0]!.review, posts[0]!.session, posts[0]!.preview], [false, "left", undefined]);
  assert.ok(pr!.body.includes("<!-- bucky:coding auto -->"));

  assert.equal((await publishing("here", "none", { review: true })).state, "review");
  assert.deepEqual([asked, posts.map(p => p.action ?? "publish")], [[], ["revise", "publish"]]);
  assert.equal((await publishing("here", "none")).state, "review");
  assert.equal((await publishing("left", "none")).state, "armed");

  const own = commit("page.ts", "three");
  git("push", "-q", "origin", `${git("commit-tree", "HEAD^{tree}", "-p", "HEAD~1", "-m", "Bring up to date")}:refs/heads/topic`);
  await assert.rejects(publishing("left", "none"), /topic has newer commits on GitHub.*git merge FETCH_HEAD/);
  assert.equal(git("rev-parse", "FETCH_HEAD"), remoteHead());
  git("push", "-qf", "origin", `${own}:refs/heads/topic`);

  commit(".github/workflows/ci.yml", "name: CI");
  assert.equal((await publishing("left", "none")).state, "review");
  assert.equal(posts.at(-1)!.held, ".github/workflows/ci.yml decides what can merge here");
});

test("a visual PR uses the committed app, a temporary recipe or the existing contract without changing the repo", async () => {
  const { previewApp } = await import("../../../abilities/coding/scripts/preview.ts");
  const repoDir = mkdtempSync(join(tmpdir(), "coding-preview-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repoDir, encoding: "utf8" }).trim();
  git("init", "-q");
  const commit = () => {
    git("add", ".");
    git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "Site");
    return { kind: "commit" as const, repoDir, head: git("rev-parse", "HEAD") };
  };
  for (const framework of ["vite", "next", "astro"]) {
    writeFileSync(join(repoDir, "package.json"), JSON.stringify({ scripts: { build: framework + " build" }, dependencies: { [framework]: "1" } }));
    writeFileSync(join(repoDir, "package-lock.json"), "{}");
    const target = previewApp(commit()).targets[0];
    assert.equal(target.install, "npm ci");
    assert.ok(target.boot.serve.includes(framework) && target.boot.serve.includes("$PORT"));
    if (framework === "vite") assert.ok(target.boot.serve.includes('__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS="${PREVIEW_ORIGIN#https://}"'));
    assert.equal(git("status", "--porcelain"), "");
  }
  writeFileSync(join(repoDir, "pnpm-lock.yaml"), "");
  const unknown = commit();
  assert.throws(() => previewApp(unknown), /--preview-config/);
  const fallback = join(mkdtempSync(join(tmpdir(), "recipe-")), "app.json");
  writeFileSync(fallback, JSON.stringify({ version: 2, targets: [{ name: "demo", boot: { serve: "pnpm start" } }] }));
  assert.equal(previewApp(unknown, fallback).targets[0].name, "demo");
  mkdirSync(join(repoDir, ".preview"));
  writeFileSync(join(repoDir, ".preview/app.json"), "broken");
  assert.throws(() => previewApp(commit(), fallback), /not JSON/);
});
