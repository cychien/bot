import assert from "node:assert/strict";
import * as fs from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { describe, test } from "node:test";
import type { TreeSource } from "../src/preview/app.ts";
import type { Jail, JailTask, ServeSpec, TaskResult } from "../src/preview/jail.ts";
import type { ServiceName } from "../src/preview/names.ts";
import { Platform, type Ran, type Registered } from "../src/preview/platform.ts";
import { DRAFT_LIFETIME_MS, PreviewRuntime, sweepPlan, upPlan, type Have } from "../src/preview/runtime.ts";
import { holdLock, StateDir, type PreviewState } from "../src/preview/state.ts";
import { parseArgs, parseShootRequest, UsageError } from "../src/preview/cli.ts";

const HOST = { sprite: "project-site", org: "bot-979" };
const A = "a".repeat(40);
const B = "b".repeat(40);
const JAIL = "/src/preview/jail.sh";
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");

function contract(targets: { name: string; serve?: string; environment?: object }[]): string {
  return JSON.stringify({ version: 2, targets: targets.map((t) => ({ name: t.name, install: "npm ci", boot: { serve: t.serve ?? "npm start" }, ...(t.environment ? { environment: t.environment } : {}) })) });
}

/** A Sprite in memory: sprite-env's services, the HTTP API's url_settings, the jail's trees, and which head each port
 * serves once its service starts. A head in `broken` fails its boot. */
class World {
  services: Record<string, { process: { argv: string[] }; endpoint: { port: number }; exposure: string }> = {};
  /** Kept per name, as the platform keeps it after the service's deletion. */
  urlSettings: { auth: string; services: Record<string, { auth: string }> } = { auth: "sprite", services: {} };
  failStart = false;
  failExport = false;
  failPut = false;
  /** Fly changes no URL of an account it restricts. */
  restricted = false;
  tokenSprite = HOST.sprite;
  switchFails = false;
  testValues = new Map<string, object>();
  trees = new Set<string>();
  tasks: string[] = [];
  serving = new Map<number, string>();
  broken = new Set<string>();
  bootFailed = new Map<string, string>();
  puts = 0;
  readonly state: StateDir;
  readonly contracts = new Map<string, string>();

  constructor() {
    this.state = new StateDir(mkdtempSync(join(tmpdir(), "preview-state-")));
  }

  runtime(token: string | null = "bot-token"): PreviewRuntime {
    const jail = {
      serviceArgv: (service: string, port: number) => ["sudo", JAIL, service, String(port)],
      isService: (argv: readonly string[]) => argv[0] === "sudo" && argv[1] === JAIL,
      run: async (task: JailTask, _stdin?: unknown, frames?: (line: string) => void): Promise<TaskResult> => this.task(task, frames),
    } as unknown as Jail;
    const gateway = token === null ? null : { url: "https://gateway.example", token };
    const platform = new Platform({ spriteEnv: "sprite-env", sprite: HOST.sprite, gateway, run: async (_f, args) => this.spriteEnv(args), fetch: this.fetch });
    const valuesDir = mkdtempSync(join(tmpdir(), "values-"));
    for (const [repo, values] of this.testValues) fs.writeFileSync(join(valuesDir, `${repo}.json`), JSON.stringify(values));
    let clock = 0;
    return new PreviewRuntime({
      host: HOST,
      state: this.state,
      jail,
      platform,
      testValuesDir: valuesDir,
      probe: async (port) => (this.serving.has(port) ? { status: 200, revision: this.serving.get(port)! } : null),
      archive: () => Readable.from([]),
      now: () => (clock += 1000),
      sleep: async () => {},
    });
  }

  source(head: string, text: string): TreeSource {
    return { kind: "tree", dir: this.writeTree(text), head };
  }

  private writeTree(text: string): string {
    const dir = mkdtempSync(join(tmpdir(), "tree-"));
    fs.mkdirSync(join(dir, ".preview"));
    fs.writeFileSync(join(dir, ".preview", "app.json"), text);
    return dir;
  }

  /** What the jailed browser does per visit: a PNG, or the reason it failed for a visit named here. */
  shotFails = new Map<string, string>();
  browserDown = false;
  shoots: Extract<JailTask, { kind: "shoot" }>[] = [];

  private shoot(task: Extract<JailTask, { kind: "shoot" }>, frames?: (line: string) => void): TaskResult {
    this.shoots.push(task);
    if (this.browserDown) return { code: 1, lines: ["chromium: error while loading shared libraries"] };
    for (const [i, visit] of task.visits.entries()) {
      const why = this.shotFails.get(visit.name);
      frames!(JSON.stringify(why ? { visit: i, ok: false, why: `${visit.name}: ${why}` } : { visit: i, ok: true, png: PNG.toString("base64") }));
    }
    frames!("[chromium] a line that is not a frame");
    return { code: 0, lines: [] };
  }

  private task(task: JailTask, frames?: (line: string) => void): TaskResult {
    if (task.kind === "shoot") return this.shoot(task, frames);
    this.tasks.push(`${task.kind} ${task.service}`);
    switch (task.kind) {
      case "has":
        return { code: this.trees.has(`${task.service}/${task.head}`) ? 0 : 1, lines: [] };
      case "export":
        if (this.failExport) return { code: 2, lines: ["tar: short read"] };
        this.trees.add(`${task.service}/${task.head}`);
        return { code: 0, lines: [] };
      case "inspect": {
        const failed = this.bootFailed.get(task.service);
        return { code: 0, lines: [failed ? JSON.stringify({ revision: failed, failed: { stage: "prepare", code: 2 } }) : "null", "migration failed"] };
      }
      case "remove":
        for (const tree of [...this.trees]) if (tree.startsWith(`${task.service}/`)) this.trees.delete(tree);
        return { code: 0, lines: [] };
      case "switch":
        return { code: this.switchFails ? 1 : 0, lines: this.switchFails ? ["EROFS"] : [] };
      default:
        return { code: 0, lines: [] };
    }
  }

  /** A start reads the launch spec, as jail.sh does. */
  private start(service: string): void {
    const spec = this.state.launch(service as ServiceName) as ServeSpec;
    this.serving.delete(spec.port);
    if (this.broken.has(spec.head) || this.broken.has(`${service}@${spec.head}`)) this.bootFailed.set(service, spec.head);
    else this.serving.set(spec.port, spec.head);
  }

  private spriteEnv(args: string[]): Ran {
    const [, verb, name] = args;
    if (verb === "list") {
      for (const [name, s] of Object.entries(this.services)) s.exposure = this.urlSettings.services[name]?.auth === "public" ? "public" : "authenticated";
      return { code: 0, stdout: JSON.stringify({ services: this.services }), stderr: "" };
    }
    if (this.failStart && (verb === "create" || verb === "restart")) return { code: 1, stdout: "", stderr: "bridge request failed status=500" };
    if (verb === "create") {
      const argv = args.slice(args.indexOf("--") + 1);
      this.services[name!] = { process: { argv }, endpoint: { port: Number(args[args.indexOf("--http-port") + 1]) }, exposure: "authenticated" };
      this.start(name!);
    } else if (verb === "restart") this.start(name!);
    else if (verb === "delete") {
      if (!this.services[name!]) return { code: 1, stdout: "", stderr: "404 service_not_found" };
      this.serving.delete(this.services[name!]!.endpoint.port);
      delete this.services[name!];
    }
    return { code: 0, stdout: "", stderr: "" };
  }

  private readonly fetch = (async (url: string, init: { method: string; body?: string; headers: Record<string, string> }) => {
    assert.equal(url, "https://gateway.example/v1/sprites/url-auth");
    assert.deepEqual([init.method, init.headers.authorization], ["POST", "Bearer bot-token"]);
    const asked = JSON.parse(init.body!) as { sprite: string; service: string; auth: string };
    if (asked.sprite !== this.tokenSprite) return new Response(`{"error":"wrong_sprite","message":"This bot token is ${this.tokenSprite}'s"}`, { status: 403 });
    const named: Record<string, { auth: string }> = { [asked.service]: { auth: asked.auth } };
    const missing = Object.keys(named).find((name) => !this.services[name]);
    if (missing) return new Response('{"error":{"code":"service_not_found"}}', { status: 404 });
    if (this.restricted || (this.failPut && Object.values(named).some((n) => n.auth === "public"))) return new Response("upstream", { status: 502 });
    this.puts++;
    Object.assign(this.urlSettings.services, named);
    return new Response(JSON.stringify({ sprite: asked.sprite, service: asked.service, auth: asked.auth }), { status: 200 });
  }) as unknown as typeof fetch;
}

describe("preview up", () => {
  test("a first boot exports, installs, starts, waits for its head, then makes it public and records it", async () => {
    const world = new World();
    const answer = await world.runtime().up({ repoDir: "/home/sprite/site", source: world.source(A, contract([{ name: "app", environment: { KEY: { test_key: "STRIPE_TEST_KEY" } } }])), pr: 7, only: null });
    assert.ok("targets" in answer);
    assert.deepEqual(answer, {
      head: A,
      url: "https://site-pr-7--project-site--default--bot-979.sprites.app/",
      ready_ms: answer.ready_ms,
      targets: [{ name: "app", service: "site-pr-7", url: "https://site-pr-7--project-site--default--bot-979.sprites.app/", waiting: ["STRIPE_TEST_KEY"], public: true }],
    });
    assert.deepEqual(world.tasks, ["has site-pr-7", "export site-pr-7", "install site-pr-7", "switch site-pr-7"]);
    assert.deepEqual(world.services["site-pr-7"]!.process.argv, ["sudo", JAIL, "site-pr-7", "4100"]);
    assert.deepEqual(world.urlSettings, { auth: "sprite", services: { "site-pr-7": { auth: "public" } } });
    assert.equal(world.puts, 2);
    assert.equal(world.state.read("site-pr-7" as ServiceName)?.head, A);
    assert.equal(world.state.launch("site-pr-7" as ServiceName)?.appPort, 4101);
  });

  test("the same head already serving is left alone", async () => {
    const world = new World();
    const runtime = world.runtime();
    const request = { repoDir: "/home/sprite/site", source: world.source(A, contract([{ name: "app" }])), pr: 7, only: null };
    await runtime.up(request);
    world.tasks = [];
    world.urlSettings.services["site-pr-7"] = { auth: "sprite" };
    await runtime.up(request);
    assert.deepEqual(world.tasks, []);
    assert.deepEqual(world.urlSettings.services, { "site-pr-7": { auth: "public" } });
  });

  test("a new head that fails to boot puts the last good head back and reports the stage", async () => {
    const world = new World();
    const runtime = world.runtime();
    await runtime.up({ repoDir: "/home/sprite/site", source: world.source(A, contract([{ name: "app" }])), pr: 7, only: null });
    world.broken.add(B);
    const answer = await runtime.up({ repoDir: "/home/sprite/site", source: world.source(B, contract([{ name: "app" }])), pr: 7, only: null });
    assert.deepEqual(answer, { failed: { stage: "boot", target: "app", summary: "the prepare stage exited 2", log: ["migration failed"] } });
    assert.equal(world.state.launch("site-pr-7" as ServiceName)?.head, A);
    assert.equal(world.state.read("site-pr-7" as ServiceName)?.head, A);
    assert.equal(world.serving.get(4100), A);
  });

  test("a first head that fails leaves nothing behind", async () => {
    const world = new World();
    world.broken.add(A);
    const answer = await world.runtime().up({ repoDir: "/home/sprite/site", source: world.source(A, contract([{ name: "app" }])), pr: 7, only: null });
    assert.equal("failed" in answer && answer.failed.stage, "boot");
    assert.deepEqual([world.services, world.state.list(), world.state.launches(), [...world.trees]], [{}, [], [], []]);
    assert.deepEqual(world.urlSettings.services, { "site-pr-7": { auth: "sprite" } });
    assert.equal(world.state.port("site-pr-8" as ServiceName), 4100);
  });

  test("a target dropped from the contract is taken down when the others are up", async () => {
    const world = new World();
    const runtime = world.runtime();
    await runtime.up({ repoDir: "/home/sprite/site", source: world.source(A, contract([{ name: "app" }, { name: "api" }])), pr: 7, only: null });
    assert.deepEqual(Object.keys(world.services).sort(), ["site-pr-7", "site-pr-7-api"]);
    assert.deepEqual([world.services["site-pr-7"]!.endpoint.port, world.services["site-pr-7-api"]!.endpoint.port], [4100, 4102]);
    await runtime.up({ repoDir: "/home/sprite/site", source: world.source(B, contract([{ name: "app" }])), pr: 7, only: null });
    assert.deepEqual(Object.keys(world.services), ["site-pr-7"]);
    assert.deepEqual(world.urlSettings.services, { "site-pr-7": { auth: "public" }, "site-pr-7-api": { auth: "sprite" } });
  });

  test("when one target fails, every target of the call keeps the head it served", async () => {
    const world = new World();
    const runtime = world.runtime();
    const text = contract([{ name: "app" }, { name: "api" }]);
    await runtime.up({ repoDir: "/home/sprite/site", source: world.source(A, text), pr: 7, only: null });
    world.broken.add(`site-pr-7-api@${B}`);
    const answer = await runtime.up({ repoDir: "/home/sprite/site", source: world.source(B, text), pr: 7, only: null });
    assert.equal("failed" in answer && answer.failed.target, "api");
    assert.deepEqual([world.serving.get(4100), world.serving.get(4102)], [A, A]);
    assert.deepEqual(world.state.list().map((h) => [h.service, h.state.head]), [["site-pr-7", A], ["site-pr-7-api", A]]);
    assert.deepEqual(world.state.launches().map((l) => l.head), [A, A]);
  });

  test("an expose that fails puts every target back", async () => {
    const world = new World();
    const runtime = world.runtime();
    const text = contract([{ name: "app" }, { name: "api" }]);
    await runtime.up({ repoDir: "/home/sprite/site", source: world.source(A, text), pr: 7, only: null });
    world.failPut = true;
    await assert.rejects(runtime.up({ repoDir: "/home/sprite/site", source: world.source(B, text), pr: 7, only: null }), /502/);
    assert.deepEqual(world.state.launches().map((l) => l.head), [A, A]);
    assert.deepEqual([world.serving.get(4100), world.serving.get(4102)], [A, A]);
  });

  test("a bot token named after another Sprite fails the boot and leaves nothing public", async () => {
    const world = new World();
    world.tokenSprite = "project-other";
    await assert.rejects(
      world.runtime().up({ repoDir: "/home/sprite/site", source: world.source(A, contract([{ name: "app" }])), pr: 7, only: null }),
      /403 .*wrong_sprite/,
    );
    assert.deepEqual(world.urlSettings.services, {});
  });

  test("a first head whose export fails leaves no port reserved and no tree", async () => {
    const world = new World();
    world.failExport = true;
    const answer = await world.runtime().up({ repoDir: "/home/sprite/site", source: world.source(A, contract([{ name: "app" }])), pr: 7, only: null });
    assert.equal("failed" in answer && answer.failed.stage, "export");
    assert.ok(world.tasks.includes("remove site-pr-7"));
    assert.equal(world.state.port("other-pr-1" as ServiceName), 4100);
  });

  test("a platform call that throws puts the previous head back before it reports", async () => {
    const world = new World();
    const runtime = world.runtime();
    await runtime.up({ repoDir: "/home/sprite/site", source: world.source(A, contract([{ name: "app" }])), pr: 7, only: null });
    world.failStart = true;
    await assert.rejects(runtime.up({ repoDir: "/home/sprite/site", source: world.source(B, contract([{ name: "app" }])), pr: 7, only: null }), /bridge request failed/);
    assert.equal(world.state.launch("site-pr-7" as ServiceName)?.head, A);
  });

  test("a switch that fails is an error, and the state keeps the head it had", async () => {
    const world = new World();
    world.switchFails = true;
    await assert.rejects(world.runtime().up({ repoDir: "/home/sprite/site", source: world.source(A, contract([{ name: "app" }])), pr: 7, only: null }), /jailed switch of site-pr-7 exited 1: EROFS/);
    assert.equal(world.state.read("site-pr-7" as ServiceName), null);
  });

  test("a name made public before its service was deleted is private again until the new head is healthy", async () => {
    const world = new World();
    world.urlSettings.services["site-pr-7"] = { auth: "public" };
    world.broken.add(A);
    await world.runtime().up({ repoDir: "/home/sprite/site", source: world.source(A, contract([{ name: "app" }])), pr: 7, only: null });
    assert.deepEqual(world.urlSettings.services, { "site-pr-7": { auth: "sprite" } });
  });

  test("a test key comes from the repository's own values, never another repository's", async () => {
    const world = new World();
    world.testValues.set("other", { STRIPE_TEST_KEY: "sk_test_other" });
    world.testValues.set("site", { SITE_KEY: "sk_test_site" });
    const text = contract([{ name: "app", environment: { A: { test_key: "STRIPE_TEST_KEY" }, B: { test_key: "SITE_KEY" } } }]);
    const answer = await world.runtime().up({ repoDir: "/home/sprite/site", source: world.source(A, text), pr: 7, only: null });
    assert.deepEqual("targets" in answer && answer.targets[0]!.waiting, ["STRIPE_TEST_KEY"]);
    assert.deepEqual(world.state.launch("site-pr-7" as ServiceName)?.env, { B: "sk_test_site" });
  });

  test("without a bot token the preview boots private and nothing asks the gateway", async () => {
    const world = new World();
    const answer = await world.runtime(null).up({ repoDir: "/home/sprite/site", source: world.source(A, contract([{ name: "app" }])), pr: 7, only: null });
    assert.equal("targets" in answer && answer.targets[0]!.public, false);
    assert.equal(world.puts, 0);
  });

  test("a contract that does not parse stops before anything runs", async () => {
    const world = new World();
    const answer = await world.runtime().up({ repoDir: "/home/sprite/site", source: world.source(A, '{"version":1}'), pr: 7, only: null });
    assert.equal("failed" in answer && answer.failed.stage, "contract");
    assert.deepEqual(world.tasks, []);
  });
});

describe("working previews", () => {
  const draft = "123456abcdef";
  const service = `draft-${draft}` as ServiceName;
  const repoDir = "/home/sprite/site";
  const text = contract([{ name: "api" }, { name: "web", environment: { KEY: { test_key: "PRIVATE" } } }]);

  test("refreshes a single draft independently of PR review, retains the last good revision and reclaims it", async () => {
    const world = new World();
    world.testValues.set(draft, { PRIVATE: "repository-value" });
    const runtime = world.runtime();
    const request = { repoDir, source: world.source(A, text), pr: null, only: "web", draft, page: "/settings" };
    const first = await runtime.up(request);
    assert.ok("targets" in first);
    assert.deepEqual(first.targets.map(t => [t.service, t.public, t.waiting]), [[service, true, ["PRIVATE"]]]);
    const kept = () => [world.state.read(service)!.url, world.state.read(service)!.folder];
    assert.deepEqual(kept(), [`${first.url}settings`, repoDir]);
    await runtime.up({ ...request, page: "/demo?next=/prices" });
    assert.deepEqual(kept(), [`${first.url}demo?next=/prices`, repoDir]);
    await runtime.up({ repoDir, source: request.source, pr: 7, only: "web", slug: "owner/site" });
    assert.equal(world.state.list().find(({ state }) => state.pr === 7)?.state.folder, undefined);
    world.broken.add(B);
    const next = { ...request, source: world.source(B, text) };
    assert.ok("failed" in await runtime.up(next));
    assert.equal(world.state.read(service)?.head, A);
    world.broken.delete(B);
    await assert.rejects(runtime.up({ ...next, checkLink: async () => { throw new Error("page missing"); } }), /page missing/);
    assert.equal(world.serving.get(world.state.read(service)!.port), A);
    const refreshed = await runtime.up(next);
    assert.ok("url" in refreshed);
    assert.equal(refreshed.url, first.url);
    assert.equal(world.state.read(service)?.head, B);
    await runtime.sweep(repoDir, new Set());
    await runtime.collect(async (slug, pr) => {
      assert.deepEqual([slug, pr], ["owner/site", 7]);
      return true;
    });
    assert.deepEqual(Object.keys(world.services), [service]);
    const expire = () => world.state.write(service, { ...world.state.read(service)!, booted_at: new Date(-DRAFT_LIFETIME_MS).toISOString() });
    expire();
    await runtime.up(next);
    let queries = 0;
    const closed = async () => { queries++; return true; };
    await runtime.collect(closed);
    assert.ok(world.state.read(service));
    expire();
    await runtime.collect(closed);
    assert.equal(queries, 0);
    assert.equal(world.urlSettings.services[service]?.auth, "sprite");
    assert.deepEqual(world.services, {});
    assert.deepEqual(world.state.list(), []);
    assert.deepEqual(fs.readdirSync(join(world.state.root, "ports")), []);
    assert.equal(world.trees.size, 0);
  });

  test("a draft whose link Fly will not change leaves nothing behind, however often it is tried", async () => {
    const world = new World();
    world.restricted = true;
    const request = { repoDir, source: world.source(A, text), pr: null, only: "web", draft, page: "/" };
    for (const attempt of ["first", "second"]) {
      await assert.rejects(world.runtime().up(request), /the gateway answered 502/);
      assert.deepEqual([world.services, world.state.launch(service), fs.readdirSync(join(world.state.root, "ports")), world.trees.size], [{}, null, [], 0], attempt);
    }
  });

  test("stop and uninstall affect only the intended drafts and cannot create private or misnamed links", async () => {
    const world = new World();
    const runtime = world.runtime();
    const request = { repoDir, source: world.source(A, text), pr: null, only: "web", draft, page: "/" };
    assert.ok("failed" in await world.runtime(null).up(request));
    assert.ok("failed" in await runtime.up({ ...request, draft: "site-pr-7" }));
    await assert.rejects(runtime.up({ ...request, checkLink: async () => { throw new Error("unreachable"); } }), /unreachable/);
    assert.deepEqual(world.state.list(), []);
    assert.equal(world.urlSettings.services[service]?.auth, "sprite");
    assert.deepEqual(world.services, {});
    await runtime.up(request);
    await runtime.up({ ...request, draft: "987654abcdef" });
    await runtime.stopDraft(draft);
    await runtime.stopDraft(draft);
    assert.deepEqual(Object.keys(world.services), ["draft-987654abcdef"]);
    await runtime.collect(async () => false, true);
    assert.deepEqual(world.services, {});
  });
});

test("a preview outlives the release of the box that made it", async () => {
  const world = new World();
  const runtime = world.runtime();
  const source = world.source(A, contract([{ name: "web" }]));
  const pull = { repoDir: "/home/sprite/site", source, pr: 7, only: "web" };
  await runtime.up({ ...pull, pr: null, draft: "123456abcdef", page: "/" });
  await runtime.up(pull);
  await runtime.up({ ...pull, pr: 8, slug: "owner/site" });
  const names = ["draft-123456abcdef", "site-pr-7", "site-pr-8"];
  const heads = () => names.map((name) => world.serving.get(world.services[name]!.endpoint.port));
  const tend = () => runtime.collect(async () => false);
  for (const name of names) {
    world.services[name]!.process.argv[1] = "/an/older/release/jail.sh";
    world.serving.delete(world.services[name]!.endpoint.port);
  }
  world.failStart = true;
  await tend();
  assert.deepEqual(heads(), [undefined, undefined, undefined]);
  world.failStart = false;
  await tend();
  assert.deepEqual(heads(), [A, A, A]);
  const running = names.map((name) => world.services[name]);
  await tend();
  assert.deepEqual(names.map((name) => world.services[name]!.process.argv[1]), [JAIL, JAIL, JAIL]);
  assert.ok(names.every((name, i) => world.services[name] === running[i] && running[i]!.exposure === "public"), "none is registered twice");
});

describe("preview down and sweep", () => {
  test("collects only closed Coding pulls, once per repo and PR, without deleting a new deployment", async () => {
    const world = new World();
    const runtime = world.runtime();
    const repoDir = "/home/sprite/site";
    const source = world.source(A, contract([{ name: "app" }, { name: "api" }]));
    const request = { repoDir, source, pr: 7, only: null, slug: "owner/site" };
    await runtime.up(request);
    await runtime.up({ ...request, pr: 8, only: "app" });
    await runtime.up({ repoDir, source, pr: 9, only: "app" });
    assert.ok("failed" in await runtime.up({ ...request, slug: "other/site" }));
    const seen: string[] = [];
    await runtime.collect(async (slug, pr) => {
      seen.push(`${slug}#${pr}`);
      return pr === 7;
    });
    assert.deepEqual(seen.sort(), ["owner/site#7", "owner/site#8"]);
    assert.deepEqual(Object.keys(world.services), ["site-pr-8", "site-pr-9"]);
    assert.equal(world.urlSettings.services["site-pr-7"]!.auth, "sprite");
    assert.equal(world.urlSettings.services["site-pr-7-api"]!.auth, "sprite");
    assert.deepEqual(world.state.launches().map(l => l.service).sort(), ["site-pr-8", "site-pr-9"]);
    assert.deepEqual(fs.readdirSync(join(world.state.root, "ports")).sort(), ["site-pr-8", "site-pr-9"]);
    assert.deepEqual([...world.trees], [`site-pr-8/${A}`, `site-pr-9/${A}`]);
    await runtime.collect(async () => {
      await runtime.up({ ...request, pr: 8, only: "app", source: world.source(B, contract([{ name: "app" }])) });
      return true;
    });
    assert.equal(world.state.list().find(h => h.state.pr === 8)?.state.head, B);
    await runtime.sweep(repoDir, new Set());
    assert.deepEqual(Object.keys(world.services), ["site-pr-8"]);
    await runtime.collect(async () => true);
    assert.deepEqual(world.services, {});
  });

  test("down conceals, unregisters, and removes the trees and the state of the pull request alone", async () => {
    const world = new World();
    const runtime = world.runtime();
    for (const pr of [7, 8]) await runtime.up({ repoDir: "/home/sprite/site", source: world.source(A, contract([{ name: "app" }])), pr, only: null });
    assert.deepEqual(await runtime.down("/home/sprite/site", 7), { down: [{ service: "site-pr-7", pr: 7 }] });
    assert.deepEqual(Object.keys(world.services), ["site-pr-8"]);
    assert.deepEqual(world.urlSettings.services, { "site-pr-7": { auth: "sprite" }, "site-pr-8": { auth: "public" } });
    assert.deepEqual([...world.trees], [`site-pr-8/${A}`]);
    assert.deepEqual(world.state.list().map((h) => h.service), ["site-pr-8"]);
    assert.deepEqual(await runtime.down("/home/sprite/site", 7), { down: [] });
  });

  test("a preview whose URL the platform won't make private is gone at once, and all it left with the next try", async () => {
    const world = new World();
    const runtime = world.runtime();
    const up = { repoDir: "/home/sprite/site", source: world.source(A, contract([{ name: "app" }])), pr: 7, only: null };
    await runtime.up(up);
    world.restricted = true;
    await assert.rejects(runtime.down("/home/sprite/site", 7), /setting site-pr-7 sprite/);
    assert.deepEqual(world.services, {});
    world.restricted = false;
    assert.deepEqual(await runtime.down("/home/sprite/site", 7), { down: [{ service: "site-pr-7", pr: 7 }] });
    assert.deepEqual([[...world.trees], world.state.list()], [[], []]);
    world.restricted = true;
    await assert.rejects(runtime.up(up), /setting site-pr-7 sprite/);
    assert.deepEqual(world.services, {});
  });

  test("sweep keeps the open pull requests and takes down the rest", async () => {
    const world = new World();
    const runtime = world.runtime();
    for (const pr of [7, 8, 9]) await runtime.up({ repoDir: "/home/sprite/site", source: world.source(A, contract([{ name: "app" }])), pr, only: null });
    const answer = await runtime.sweep("/home/sprite/site", new Set([8]));
    assert.deepEqual(answer.down.map((d) => d.pr), [7, 9]);
    assert.deepEqual(Object.keys(world.services), ["site-pr-8"]);
  });

  const have = (service: string, repo: string, pr: number): Have => ({ service: service as ServiceName, state: { repo, pr, target: "app", head: A, port: 4100, url: "", booted_at: "" } as PreviewState });
  const jailed = (name: string): Registered => ({ name, argv: ["sudo", JAIL, name, "4100"], port: 4100, exposure: "public" });
  const isPreview = (argv: readonly string[]) => argv[1] === JAIL;

  test("sweep finds a registered preview with no state by its repository key, and never another repository's", () => {
    assert.deepEqual(
      sweepPlan("site", new Set([2]), [have("other-pr-1", "other", 1)], [jailed("site-pr-1"), jailed("site-pr-2"), jailed("other-pr-1"), jailed("other-pr-3"), { ...jailed("site-pr-4"), argv: ["x"] }], isPreview, HOST),
      ["site-pr-1"],
    );
    assert.deepEqual(sweepPlan("a-very-long-repository-name", new Set(), [], [jailed("a-very-long-r-pr-4821")], isPreview, HOST), ["a-very-long-r-pr-4821"]);
    assert.deepEqual(sweepPlan("foobar", new Set(), [], [jailed("foo-pr-7"), jailed("foobar-pr-7")], isPreview, HOST), ["foobar-pr-7"]);
    assert.deepEqual(sweepPlan("foobar-extended", new Set(), [], [jailed("foo-pr-7")], isPreview, HOST), []);
  });

  test("upPlan keeps a service already on the head and drops what the contract no longer names", () => {
    assert.deepEqual(upPlan(["s-pr-1", "s-pr-1-api"] as ServiceName[], [have("s-pr-1", "s", 1), { ...have("s-pr-1-web", "s", 1), state: { ...have("s-pr-1-web", "s", 1).state, head: B } }], A), {
      live: ["s-pr-1"],
      boot: ["s-pr-1-api"],
      drop: ["s-pr-1-web"],
    });
  });
});

describe("preview state and arguments", () => {
  test("each service reserves its own port pair at once, keeps it, and a freed pair is reused", () => {
    const state = new StateDir(mkdtempSync(join(tmpdir(), "ports-")));
    assert.equal(state.port("s-pr-1" as ServiceName), 4100);
    assert.equal(state.port("s-pr-1-api" as ServiceName), 4102);
    assert.equal(state.port("s-pr-1" as ServiceName), 4100);
    state.remove("s-pr-1" as ServiceName);
    assert.equal(state.port("s-pr-3" as ServiceName), 4100);
  });

  test("a launch written before ports were reserved still holds its port", () => {
    const state = new StateDir(mkdtempSync(join(tmpdir(), "ports-")));
    state.writeLaunch({ v: 1, kind: "serve", service: "old-pr-1", port: 4100, appPort: 4101, head: A, dir: ".", origin: "", env: {}, boot: { prepare: null, seed: null, serve: "x" } } as ServeSpec);
    assert.equal(state.port("new-pr-1" as ServiceName), 4102);
  });

  test("a lock held by a live process waits, and one whose holder died is taken over", () => {
    const dir = mkdtempSync(join(tmpdir(), "locks-"));
    const release = holdLock(join(dir, "a.lock"));
    let t = 0;
    assert.throws(() => holdLock(join(dir, "a.lock"), 0, () => (t += 1)), /is held by pid/);
    release();
    fs.writeFileSync(join(dir, "b.lock"), "999999");
    holdLock(join(dir, "b.lock"), 0)();
  });

  test("arguments", () => {
    assert.deepEqual(parseArgs(["up", "/r", "12", "--head", A, "--target", "api"]), { name: "up", repoDir: "/r", pr: 12, head: A, target: "api", tree: null });
    assert.deepEqual(parseArgs(["sweep", "/r", "--keep", ""]), { name: "sweep", repoDir: "/r", keep: [] });
    assert.deepEqual(parseArgs(["sweep", "/r", "--keep", "3,4"]), { name: "sweep", repoDir: "/r", keep: [3, 4] });
    assert.deepEqual(parseArgs(["status", "--json"]), { name: "status", json: true });
    for (const argv of [["up", "/r", "12", "--head", "abc"], ["up", "/r", "0", "--head", A], ["down", "/r"], ["sweep", "/r"], ["shoot", "/r", "1"], ["status", "--head", A], []]) {
      assert.throws(() => parseArgs(argv), UsageError, argv.join(" "));
    }
  });
});

describe("preview shoot", () => {
  const SITE = "https://site-pr-7--project-site--default--bot-979.sprites.app";
  const ADMIN = "https://site-pr-7-admin--project-site--default--bot-979.sprites.app";
  const signedIn = JSON.stringify({
    version: 2,
    targets: [
      { name: "web", install: "npm ci", boot: { serve: "npm start" }, sign_in_path: "/dev/sign-in", scenarios: [{ name: "pricing", path: "/pricing" }], landing_scenario: "pricing" },
      { name: "admin", install: "npm ci", boot: { serve: "npm start" } },
    ],
  });

  async function booted(world: World, text: string) {
    const runtime = world.runtime();
    const source = world.source(A, text);
    const up = await runtime.up({ repoDir: "/home/sprite/site", source, pr: 7, only: null });
    assert.ok("targets" in up);
    return { runtime, source };
  }

  test("opens every target's smoke pages and each named shot in the jailed browser and writes their PNGs", async () => {
    const world = new World();
    const { runtime, source } = await booted(world, signedIn);
    const answer = await runtime.shoot("/home/sprite/site", source, 7, {
      session: "reviewer",
      shots: [{ target: null, path: "/account", selector: null }, { target: "admin", path: "/users", selector: "#table" }],
    });
    assert.ok("named" in answer);
    assert.deepEqual(world.shoots[0]!.allowed, [SITE, ADMIN]);
    assert.deepEqual(world.shoots[0]!.visits.map((v) => [v.group, v.name, v.url, v.fullPage, v.stays, v.viaSignIn]), [
      ["smoke", "web /", `${SITE}/dev/sign-in?next=/`, false, false, true],
      ["smoke", "web pricing", `${SITE}/dev/sign-in?next=/pricing`, false, false, true],
      ["smoke", "admin /", `${ADMIN}/`, false, false, false],
      ["named", "/account", `${SITE}/dev/sign-in?next=/account`, true, true, true],
      ["named", "admin:/users", `${ADMIN}/users`, false, true, false],
    ]);
    const shots = join(world.state.root, "shots", "site-pr-7", A);
    assert.deepEqual(answer, {
      head: A,
      landing_url: `${SITE}/dev/sign-in?next=/account`,
      named: [
        { name: "/account", path: "/account", file: join(shots, "shot-1.png") },
        { name: "admin:/users", path: "/users", file: join(shots, "shot-2.png") },
      ],
      smoke: [
        { name: "web /", path: "/", file: join(shots, "smoke-1.png") },
        { name: "web pricing", path: "/pricing", file: join(shots, "smoke-2.png") },
        { name: "admin /", path: "/", file: join(shots, "smoke-3.png") },
      ],
      failures: [],
    });
    assert.deepEqual(fs.readFileSync(join(shots, "shot-2.png")), PNG);
  });

  test("keeps only the newest head's images, and taking the preview down removes them", async () => {
    const world = new World();
    const { runtime, source } = await booted(world, signedIn);
    const older = join(world.state.root, "shots", "site-pr-7", "c".repeat(40));
    fs.mkdirSync(older, { recursive: true });
    await runtime.shoot("/home/sprite/site", source, 7, { session: "reviewer", shots: [] });
    assert.deepEqual(fs.readdirSync(join(world.state.root, "shots", "site-pr-7")), [A]);
    await runtime.down("/home/sprite/site", 7);
    assert.equal(fs.existsSync(join(world.state.root, "shots", "site-pr-7")), false);
  });

  test("a signed-out request skips the sign-in route, and with no shots the link opens the landing scenario", async () => {
    const world = new World();
    const { runtime, source } = await booted(world, signedIn);
    const out = await runtime.shoot("/home/sprite/site", source, 7, { session: "signed-out", shots: [{ target: null, path: "/", selector: null }] });
    assert.ok("named" in out);
    assert.equal(out.landing_url, `${SITE}/`);
    assert.deepEqual(world.shoots[0]!.visits.filter((v) => v.group === "named").map((v) => [v.url, v.viaSignIn]), [[`${SITE}/`, false]]);
    const none = await runtime.shoot("/home/sprite/site", source, 7, { session: "reviewer", shots: [] });
    assert.ok("named" in none);
    assert.equal(none.landing_url, `${SITE}/dev/sign-in?next=/pricing`);
  });

  test("a page that fails is listed and photographs nothing, and the others still land", async () => {
    const world = new World();
    const { runtime, source } = await booted(world, contract([{ name: "app" }]));
    world.shotFails.set("/broken", "the page threw TypeError: x is undefined");
    const answer = await runtime.shoot("/home/sprite/site", source, 7, { session: "reviewer", shots: [{ target: null, path: "/broken", selector: null }] });
    assert.ok("named" in answer);
    assert.deepEqual([answer.named, answer.smoke.length, answer.failures], [[], 1, ["/broken: the page threw TypeError: x is undefined"]]);
  });

  test("refuses a head that is not up, a target the contract lacks, and a browser that never starts", async () => {
    const world = new World();
    const { runtime, source } = await booted(world, contract([{ name: "app" }]));
    assert.deepEqual(await runtime.shoot("/home/sprite/site", world.source(B, contract([{ name: "app" }])), 7, { session: "reviewer", shots: [] }), {
      failed: { stage: "browser", target: "app", summary: `the preview of ${B.slice(0, 12)} is not up: run \`skit preview up\` first`, log: [] },
    });
    assert.deepEqual(await runtime.shoot("/home/sprite/site", source, 7, { session: "reviewer", shots: [{ target: "admin", path: "/", selector: null }] }), {
      failed: { stage: "contract", target: "admin", summary: ".preview/app.json declares no target admin", log: [] },
    });
    world.browserDown = true;
    assert.deepEqual(await runtime.shoot("/home/sprite/site", source, 7, { session: "reviewer", shots: [] }), {
      failed: { stage: "browser", target: null, summary: "the browser could not start", log: ["chromium: error while loading shared libraries"] },
    });
  });
});

describe("the shoot request on stdin", () => {
  test("takes only the session and the shots land's codec wrote", () => {
    assert.deepEqual(parseShootRequest('{"session":"reviewer","shots":[{"target":null,"path":"/a?b=1","selector":"#x"}]}'), {
      session: "reviewer",
      shots: [{ target: null, path: "/a?b=1", selector: "#x" }],
    });
    for (const bad of [
      "not json",
      '{"session":"admin","shots":[]}',
      '{"session":"reviewer","shots":[],"allowed":["https://evil.example"]}',
      '{"session":"reviewer","shots":[{"target":null,"path":"https://evil.example/","selector":null}]}',
      '{"session":"reviewer","shots":[{"target":"Bad Name","path":"/","selector":null}]}',
    ]) {
      assert.throws(() => parseShootRequest(bad), UsageError, bad);
    }
    assert.deepEqual(parseArgs(["shoot", "/home/sprite/site", "7", "--head", A]), { name: "shoot", repoDir: "/home/sprite/site", pr: 7, head: A, tree: null });
    assert.deepEqual(parseArgs(["shoot", "/home/sprite/site", "900000000", "--head", A, "--tree", "/tmp/proof"]),
      { name: "shoot", repoDir: "/home/sprite/site", pr: 900000000, head: A, tree: "/tmp/proof" });
  });
});
