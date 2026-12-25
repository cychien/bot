import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { preview } from "../../../abilities/coding/scripts/preview.ts";
import type { UpRequest } from "../src/preview/runtime.ts";

test("a draft link shows work on disk without changing Git or shipping local files", async t => {
  const app = mkdtempSync(join(tmpdir(), "draft-site-"));
  t.after(() => rmSync(app, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: app, encoding: "utf8" });
  const put = (name: string, data: string) => writeFileSync(join(app, name), data);
  git("init", "-q", "-b", "work");
  put("package.json", JSON.stringify({ devDependencies: { vite: "1" }, scripts: { build: "vite build" } }));
  put("index.html", "staged");
  put(".env.local", "private");
  put(".gitignore", "secret.txt");
  put("deleted.html", "no longer here");
  git("add", ".");
  rmSync(join(app, "deleted.html"));
  put("index.html", "on disk");
  put("added.html", "new");
  put("secret.txt", "ignored");
  put(".dev.vars", "local");
  const before = git("status", "--porcelain");
  let revision = "";
  let content = "";
  let exported = "";
  const server = createServer((req, res) => {
    res.setHeader("x-preview-revision", revision);
    if (req.url === "/away") return void res.writeHead(302, { location: "https://example.org" }).end();
    if (req.url !== "/settings?tab=profile") return void res.writeHead(404).end();
    res.end(content);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  const drafts = new Set<string>();
  const open = () => ({
    async up(request: UpRequest) {
      assert.equal(request.pr, null);
      assert.equal(request.source.kind, "tree");
      assert.equal(request.only, "web");
      assert.equal(request.contract?.targets[0].boot.prepare, "npm run build");
      exported = request.source.dir;
      for (const file of [".git", ".env.local", ".dev.vars", "secret.txt", "deleted.html"]) {
        assert.ok(!existsSync(join(exported, file)), file);
      }
      content = ["index.html", "added.html"].map(file => readFileSync(join(exported, file), "utf8")).join(" ");
      revision = request.source.head;
      drafts.add(request.draft);
      await request.checkLink!(new URL(request.page, url).href);
      return { url, head: revision, ready_ms: 1, targets: [{ name: "web", service: "draft-" + request.draft, url, public: true, waiting: [] }] };
    },
    async stopDraft(key: string) { assert.ok(drafts.delete(key)); },
  });
  const page = "/settings?tab=profile";
  const first = await preview(app, { page }, open);
  assert.equal(first.url, url + "settings?tab=profile");
  assert.ok(!existsSync(exported));
  assert.equal(await (await fetch(first.url!)).text(), "on disk new");
  assert.equal(git("status", "--porcelain"), before);
  assert.equal(git("show", ":index.html"), "staged");
  assert.equal(git("for-each-ref").trim(), "");
  assert.equal((await preview(app, { page }, open)).revision, first.revision);
  put("added.html", "updated");
  const second = await preview(app, { page }, open);
  assert.equal(second.url, first.url);
  assert.notEqual(second.revision, first.revision);
  assert.equal(await (await fetch(first.url!)).text(), "on disk updated");
  await assert.rejects(preview(app, { page: "/missing" }, open), /HTTP 404/);
  await assert.rejects(preview(app, { page: "/away" }, open), /HTTP 302/);
  await assert.rejects(preview(app, { page: "//outside" }, open), /path on the app/);
  assert.equal(drafts.size, 1);
  await preview(app, { stop: true }, open);
  assert.equal(drafts.size, 0);
});

test("a worktree has one link through a renamed branch, and a shared checkout one for each branch", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "draft-keys-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const shared = join(root, "site");
  const own = join(root, "own");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });
  git(root, "init", "-q", "-b", "main", shared);
  git(shared, "commit", "-q", "--allow-empty", "-m", "first");
  git(shared, "worktree", "add", "-q", "-b", "red", own);
  const keyOf = async (folder: string) => {
    let key = "";
    await preview(folder, { stop: true }, () => ({ up: () => assert.fail(), stopDraft: async (draft: string) => void (key = draft) }));
    return key;
  };
  const [inShared, inOwn] = [await keyOf(shared), await keyOf(own)];
  git(shared, "switch", "-qc", "other");
  git(own, "branch", "-m", "crimson");
  assert.notEqual(await keyOf(shared), inShared);
  assert.equal(await keyOf(own), inOwn);
  assert.notEqual(inOwn, inShared);
});

test("a standalone folder supports a custom command and a failed draft does not leak a snapshot or link", async t => {
  const root = mkdtempSync(join(tmpdir(), "draft-custom-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const app = mkdtempSync(join(root, "demo-"));
  writeFileSync(join(app, "index.html"), "demo");
  const config = join(root, "preview.json");
  const options = { "preview-config": config, target: "static" };
  const revisions = new Set<string>();
  let dir = "";
  for (const serve of ["node demo.js", "node server.js"]) {
    writeFileSync(config, JSON.stringify({ version: 2, targets: [{ name: "static", boot: { serve } }] }));
    await assert.rejects(preview(app, options, () => ({
      async up(request) {
        assert.equal(request.source.kind, "tree");
        dir = request.source.dir;
        assert.equal(request.contract?.targets[0].boot.serve, serve);
        revisions.add(request.source.head);
        return { failed: { stage: "boot", target: "static", summary: "missing entry", log: ["sensitive"] } };
      },
      async stopDraft() { assert.fail(); },
    })), { message: "Preview failed at boot: missing entry" });
    assert.ok(!existsSync(dir));
  }
  assert.equal(revisions.size, 2);
});
