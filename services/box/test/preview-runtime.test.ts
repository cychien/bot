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
import { PreviewRuntime, sweepPlan, upPlan, type Have } from "../src/preview/runtime.ts";
import { holdLock, StateDir, type PreviewState } from "../src/preview/state.ts";
import { parseArgs, UsageError } from "../src/preview/cli.ts";

const HOST = { sprite: "project-site", org: "bot-979" };
const A = "a".repeat(40);
const B = "b".repeat(40);
const JAIL = "/src/preview/jail.sh";

function contract(targets: { name: string; serve?: string; environment?: object }[]): string {
  return JSON.stringify({ version: 2, targets: targets.map((t) => ({ name: t.name, install: "npm ci", boot: { serve: t.serve ?? "npm start" }, ...(t.environment ? { environment: t.environment } : {}) })) });
}

/** A Sprite in memory: sprite-env's services, the HTTP API's url_settings, the jail's trees, and which head each port
 * serves once its service starts. A head in `broken` fails its boot. */
class World {
  services: Record<string, { process: { argv: string[] }; endpoint: { port: number }; exposure: string }> = {};
  urlSettings: { auth: string; services?: Record<string, { auth: string }> } = { auth: "sprite" };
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

  runtime(token: string | null = "sprite-token"): PreviewRuntime {
    const jail = {
      serviceArgv: (service: string, port: number) => ["sudo", JAIL, service, String(port)],
      isService: (argv: readonly string[]) => argv[0] === "sudo" && argv[1] === JAIL,
      run: async (task: JailTask): Promise<TaskResult> => this.task(task),
    } as unknown as Jail;
    const platform = new Platform({ spriteEnv: "sprite-env", sprite: HOST.sprite, token, run: async (_f, args) => this.spriteEnv(args), fetch: this.fetch, lock: () => () => {} });
    let clock = 0;
    return new PreviewRuntime({
      host: HOST,
      state: this.state,
      jail,
      platform,
      testValuesPath: "/nonexistent/test-values.json",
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

  private task(task: JailTask): TaskResult {
    this.tasks.push(`${task.kind} ${task.service}`);
    switch (task.kind) {
      case "has":
        return { code: this.trees.has(`${task.service}/${task.head}`) ? 0 : 1, lines: [] };
      case "export":
        this.trees.add(`${task.service}/${task.head}`);
        return { code: 0, lines: [] };
      case "inspect": {
        const failed = this.bootFailed.get(task.service);
        return { code: 0, lines: [failed ? JSON.stringify({ revision: failed, failed: { stage: "prepare", code: 2 } }) : "null", "migration failed"] };
      }
      case "remove":
        for (const tree of [...this.trees]) if (tree.startsWith(`${task.service}/`)) this.trees.delete(tree);
        return { code: 0, lines: [] };
      default:
        return { code: 0, lines: [] };
    }
  }

  /** A start reads the launch spec, as jail.sh does. */
  private start(service: string): void {
    const spec = this.state.launch(service as ServiceName) as ServeSpec;
    this.serving.delete(spec.port);
    if (this.broken.has(spec.head)) this.bootFailed.set(service, spec.head);
    else this.serving.set(spec.port, spec.head);
  }

  private spriteEnv(args: string[]): Ran {
    const [, verb, name] = args;
    if (verb === "list") return { code: 0, stdout: JSON.stringify({ services: this.services }), stderr: "" };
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
    assert.equal(url, `https://api.sprites.dev/v1/sprites/${HOST.sprite}`);
    assert.equal(init.headers.authorization, "Bearer sprite-token");
    if (init.method === "PUT") {
      this.puts++;
      this.urlSettings = JSON.parse(init.body!).url_settings;
      for (const [name, s] of Object.entries(this.services)) s.exposure = this.urlSettings.services?.[name]?.auth === "public" ? "public" : "authenticated";
    }
    return new Response(JSON.stringify({ name: HOST.sprite, url_settings: this.urlSettings }), { status: 200 });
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
    assert.equal(world.state.read("site-pr-7" as ServiceName)?.head, A);
    assert.equal(world.state.launch("site-pr-7" as ServiceName)?.appPort, 4101);
  });

  test("the same head already serving is left alone", async () => {
    const world = new World();
    const runtime = world.runtime();
    const request = { repoDir: "/home/sprite/site", source: world.source(A, contract([{ name: "app" }])), pr: 7, only: null };
    await runtime.up(request);
    world.tasks = [];
    const puts = world.puts;
    await runtime.up(request);
    assert.deepEqual([world.tasks, world.puts], [[], puts]);
  });

  test("a new head that fails to boot puts the last good head back and reports the stage", async () => {
    const world = new World();
    const runtime = world.runtime();
    await runtime.up({ repoDir: "/home/sprite/site", source: world.source(A, contract([{ name: "app" }])), pr: 7, only: null });
    world.broken.add(B);
    const answer = await runtime.up({ repoDir: "/home/sprite/site", source: world.source(B, contract([{ name: "app" }])), pr: 7, only: null });
    assert.deepEqual(answer, { failed: { stage: "boot", target: null, summary: "the prepare stage exited 2", log: ["migration failed"] } });
    assert.equal(world.state.launch("site-pr-7" as ServiceName)?.head, A);
    assert.equal(world.state.read("site-pr-7" as ServiceName)?.head, A);
    assert.equal(world.serving.get(4100), A);
  });

  test("a first head that fails leaves nothing behind", async () => {
    const world = new World();
    world.broken.add(A);
    const answer = await world.runtime().up({ repoDir: "/home/sprite/site", source: world.source(A, contract([{ name: "app" }])), pr: 7, only: null });
    assert.equal("failed" in answer && answer.failed.stage, "boot");
    assert.deepEqual([world.services, world.state.list(), world.state.launches(), [...world.trees], world.puts], [{}, [], [], [], 0]);
  });

  test("a target dropped from the contract is taken down when the others are up", async () => {
    const world = new World();
    const runtime = world.runtime();
    await runtime.up({ repoDir: "/home/sprite/site", source: world.source(A, contract([{ name: "app" }, { name: "api" }])), pr: 7, only: null });
    assert.deepEqual(Object.keys(world.services).sort(), ["site-pr-7", "site-pr-7-api"]);
    await runtime.up({ repoDir: "/home/sprite/site", source: world.source(B, contract([{ name: "app" }])), pr: 7, only: null });
    assert.deepEqual(Object.keys(world.services), ["site-pr-7"]);
    assert.deepEqual(world.urlSettings.services, { "site-pr-7": { auth: "public" } });
  });

  test("without a Sprite token the preview boots private and nothing calls the API", async () => {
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

describe("preview down and sweep", () => {
  test("down conceals, unregisters, and removes the trees and the state of the pull request alone", async () => {
    const world = new World();
    const runtime = world.runtime();
    for (const pr of [7, 8]) await runtime.up({ repoDir: "/home/sprite/site", source: world.source(A, contract([{ name: "app" }])), pr, only: null });
    assert.deepEqual(await runtime.down("/home/sprite/site", 7), { down: [{ service: "site-pr-7", pr: 7 }] });
    assert.deepEqual(Object.keys(world.services), ["site-pr-8"]);
    assert.deepEqual(world.urlSettings.services, { "site-pr-8": { auth: "public" } });
    assert.deepEqual([...world.trees], [`site-pr-8/${A}`]);
    assert.deepEqual(world.state.list().map((h) => h.service), ["site-pr-8"]);
    assert.deepEqual(await runtime.down("/home/sprite/site", 7), { down: [] });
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
      sweepPlan("site", new Set([2]), [have("other-pr-1", "other", 1)], [jailed("site-pr-1"), jailed("site-pr-2"), jailed("other-pr-1"), jailed("other-pr-3"), { ...jailed("site-pr-4"), argv: ["x"] }], isPreview),
      ["site-pr-1"],
    );
    assert.deepEqual(sweepPlan("a-very-long-repository-name", new Set(), [], [jailed("a-very-long-r-pr-4821")], isPreview), ["a-very-long-r-pr-4821"]);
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
  test("each service keeps its own port pair, and a freed pair is reused", () => {
    const state = new StateDir(mkdtempSync(join(tmpdir(), "ports-")));
    const spec = (service: string, port: number) => ({ v: 1, kind: "serve", service, port, appPort: port + 1, head: A, dir: ".", origin: "", env: {}, boot: { prepare: null, seed: null, serve: "x" } }) as ServeSpec;
    assert.equal(state.port("s-pr-1" as ServiceName), 4100);
    state.writeLaunch(spec("s-pr-1", 4100));
    assert.equal(state.port("s-pr-2" as ServiceName), 4102);
    state.writeLaunch(spec("s-pr-2", 4102));
    assert.equal(state.port("s-pr-1" as ServiceName), 4100);
    state.remove("s-pr-1" as ServiceName);
    assert.equal(state.port("s-pr-3" as ServiceName), 4100);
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
