import assert from "node:assert/strict";
import { execFileSync, fork } from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID, verify } from "node:crypto";
import { once } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import { SILENT_MS } from "../src/link.ts";
import { MAIN, REGISTRY, tarball } from "../src/runtime/artifacts.ts";
import type { Answer } from "../src/runtime/control.ts";
import type { Release, Report } from "../src/runtime/release.ts";
import { linkShellClis } from "../src/runtime/shellclis.ts";
import { FakeDesk } from "./fake-desk.ts";

const publisher = "../../../scripts/release-runtime.mjs";
const { packBox, publish } = await import(publisher);
const base = "a".repeat(40);
const version = "b".repeat(40);
const packed = packBox(version);

test("a release holds the source of the screen's encoder as a module, the only form that machines take", async () => {
  const files = JSON.parse(gunzipSync(packed.bytes).toString());
  assert.deepEqual(Object.keys(files).filter((name) => !/\.(ts|py|sh|json)$/.test(name)), []);
  const { videoSource } = await import("data:text/javascript," + encodeURIComponent(files["services/box/src/desktop/videoSource.ts"]));
  assert.equal(videoSource, readFileSync(new URL("../src/desktop/video.c", import.meta.url), "utf8"));
});

test("publish validates the bundle, signs the target and moves current last", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const env = { RUNTIME_SIGNING_KEY: privateKey.export({ format: "pem", type: "pkcs8" }), INCLUDE_BOX: "true", GITHUB_SHA: version };
  const records = new Map();
  const objects = {
    current: () => records.has("current.json") ? JSON.parse(records.get("current.json")) : null,
    put: (name: string, value: unknown) => records.set(name, value),
  };
  await assert.rejects(publish({ ...env, INCLUDE_BOX: "false" }, objects), /first release/);
  await publish(env, objects);
  assert.deepEqual([...records.keys()], ["box/" + packed.pin.digest, "releases/1.json", "current.json"]);
  const { target, signature } = objects.current();
  assert.equal(target.box.version, version);
  assert(verify(null, Buffer.from(JSON.stringify(target)), publicKey, Buffer.from(signature, "base64")));
  await publish(env, objects);
  assert.equal(objects.current().target.revision, 1);
  await assert.rejects(publish({ ...env, CODEX_VERSION: "latest" }, objects), /exact version/);
  records.set("current.json", JSON.stringify({ target: { ...target, revision: 2 }, signature }));
  await assert.rejects(publish(env, objects), /verify previous/);
  assert.equal(records.size, 3);
});

test("a CLI-only release verifies the pinned npm package and never promotes a failed initialization", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "runtime-publish-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const pkg = join(home, "package");
  mkdirSync(pkg);
  const { privateKey } = generateKeyPairSync("ed25519");
  const env = { RUNTIME_SIGNING_KEY: privateKey.export({ format: "pem", type: "pkcs8" }), INCLUDE_BOX: "true", GITHUB_SHA: version };
  const records = new Map();
  const objects = {
    current: () => records.has("current.json") ? JSON.parse(records.get("current.json")) : null,
    put: (name: string, value: unknown) => records.set(name, value),
  };
  await publish(env, objects);
  let cli = "2.1.352";
  let archive: Buffer;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url === tarball("claude", cli)) return new Response(Uint8Array.from(archive));
    assert.equal(url, REGISTRY + "@anthropic-ai/claude-code-linux-x64/" + cli);
    const digest = createHash("sha512").update(archive).digest("base64");
    return Response.json({ dist: { tarball: tarball("claude", cli), integrity: "sha512-" + digest } });
  });
  const bundle = (success: boolean) => {
    writeFileSync(join(pkg, "claude"), `#!/usr/bin/env node
if (process.argv[2] === "--version") console.log("${cli}");
else if (!${success}) process.exit(1);
else process.stdin.once("data", () => console.log(JSON.stringify({ type: "control_response", response: { request_id: "probe", subtype: "success" } })));
`, { mode: 0o755 });
    return execFileSync("tar", ["-czf", "-", "-C", home, "package"], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
  };
  archive = bundle(true);
  await publish({ ...env, INCLUDE_BOX: "false", CLAUDE_VERSION: cli }, objects);
  const previous = objects.current();
  assert.equal(previous.target.revision, 2);
  assert.equal(previous.target.claude.version, cli);
  assert.deepEqual(previous.target.box, packed.pin);
  cli = "2.1.353";
  archive = bundle(false);
  await assert.rejects(publish({ ...env, INCLUDE_BOX: "false", CLAUDE_VERSION: cli }, objects), /did not initialize/);
  assert.deepEqual(objects.current(), previous);
  assert(!records.has("releases/3.json"));
});

/** Long enough to count as a sleep, and short enough that the link it had is kept. */
const NAP_MS = SILENT_MS / 2;
/** The launcher asks for the next session once this one ends sooner. */
const SESSION_MARGIN_MS = 120_000;

async function machine(t: TestContext, mode: "update" | "broken" | "corrupt" | "harness" | "session", { onRefusal = (_port: number) => {} } = {}) {
  const home = mkdtempSync(join(tmpdir(), "runtime-"));
  const box = join(home, ".agents/box");
  const root = join(box, "runtime/base");
  const project = join(home, "project");
  for (const dir of [root, project]) mkdirSync(dir, { recursive: true });
  const files = JSON.parse(gunzipSync(packed.bytes).toString());
  for (const [file, text] of Object.entries<string>(files)) {
    mkdirSync(join(root, file, ".."), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  writeFileSync(join(root, "commit"), base);
  if (mode === "broken") files[MAIN] = "if (import.meta.main) process.exit(12);";
  const bytes = gzipSync(JSON.stringify(files));
  const pin = { version, digest: createHash("sha256").update(bytes).digest("hex") };
  const target: Release = { revision: 1, box: pin, claude: null, codex: null };
  const reports: Report[] = [];
  const locator = "bkl1.test.locator";
  let expiresAt = Date.now() + SESSION_MARGIN_MS + NAP_MS;
  let token = mode === "session" ? `bks1.k.account.bot.1.machine.${expiresAt}.signature` : "test";
  let sessionsIssued = 0;
  let refusedAtStartup = false;
  const desk = await FakeDesk.start(token);
  if (mode === "session") desk.caps = ["pool", "resumed"];
  const connections: (string | undefined)[] = [];
  const gateway = createServer(async (req, res) => {
    const path = "/v1/machine/runtime";
    connections.push(req.headers.connection);
    if (req.url === "/v1/machine/session" && req.headers.authorization === "Bearer " + locator) {
      if (!refusedAtStartup) {
        refusedAtStartup = true;
        res.writeHead(503).end();
        return onRefusal(doorbellPort);
      }
      if (sessionsIssued++) {
        expiresAt = Date.now() + 900_000;
        token = desk.token = `bks1.k.account.bot.1.machine.${expiresAt}.renewed`;
      }
      const deliver = (challenge: string) => fetch("http://127.0.0.1:" + doorbellPort + "/doorbell", {
        method: "POST", body: JSON.stringify({ session: { challenge, token, expiresAt } }),
      });
      const challenge = String(req.headers["x-bucky-challenge"]);
      assert.equal((await deliver("wrong")).status, 403);
      assert.equal((await deliver(challenge)).status, 204);
      assert.equal((await deliver(challenge)).status, 403);
      return res.writeHead(204).end();
    }
    if (req.url === "/v1/machine/auth" && req.headers.authorization === "Bearer " + token) {
      return res.end(JSON.stringify({ claude: { env: { CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-bucky-test" } }, git: {}, codex: null,
        leases: { expiresAt, anthropic: "test-claude", tools: "test-tools", git: "test-git", logs: "test-logs", openai: "test-openai" } }));
    }
    if (req.headers.authorization !== "Bearer " + token || req.headers["x-machine"] !== "test") return res.writeHead(401).end();
    if (req.method === "POST") {
      let body = "";
      for await (const chunk of req) body += chunk;
      reports.push(JSON.parse(body));
      return res.writeHead(204).end();
    }
    if (req.url === path) return res.end(JSON.stringify(mode === "session" ? null : target));
    if (req.url === path + "/" + pin.digest) return res.end(mode === "corrupt" ? "corrupt" : bytes);
    res.writeHead(404).end();
  }).listen(0, "127.0.0.1");
  await once(gateway, "listening");
  const url = "http://127.0.0.1:" + (gateway.address() as AddressInfo).port;
  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const doorbellPort = (socket.address() as AddressInfo).port;
  socket.close();
  const claude = join(import.meta.dirname, "fake-claude.mjs");
  const codex = join(import.meta.dirname, "fake-codex.mjs");
  const config = { sprite: "test", url, project: { name: "test", dir: project }, desk: desk.url, tools: url, telemetry: url,
    gateway: url, claude, codex, modelAuth: { kind: mode === "session" ? "gateway" : "subscription" }, hold: { doorbellPort } };
  writeFileSync(join(box, "config.json"), JSON.stringify(config));
  const slept = join(home, "slept");
  writeFileSync(join(home, "clock.mjs"), `import { existsSync } from "node:fs";
const clock = Date.now;
Date.now = () => clock() + (existsSync(${JSON.stringify(slept)}) ? ${NAP_MS} : 0);
`);
  /** What a nap looks like from inside: every process carries on, and the clock has jumped. */
  const resume = () => writeFileSync(slept, "");
  /** The launcher seems to have one connection open, and what root is asked to do is only written down. */
  const bin = join(home, "bin");
  const asRoot = join(home, "sudo.log");
  mkdirSync(bin);
  writeFileSync(join(bin, "sudo"), `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(asRoot)}
`, { mode: 0o755 });
  const env = {
    NODE_OPTIONS: "--import=" + pathToFileURL(join(home, "clock.mjs")).href,
    PATH: bin + ":" + process.env.PATH, HOME: home, BOT_TOKEN: mode === "session" ? locator : token, CLAUDE_CODE_OAUTH_TOKEN: "fake",
    FAKE_CLAUDE_LOG: join(home, "claude.log"), FAKE_CLAUDE_STATE: home,
    FAKE_CODEX_LOG: join(home, "codex.log"), FAKE_CODEX_STATE: home,
    BOX_MANAGED: "1",
  };
  const sessions = { claude: randomUUID(), codex: randomUUID() };
  function turn(key: string, text: string, fresh = false, harness: "claude" | "codex" = "claude") {
    desk.send({ t: "turn", turn: key, session: { id: sessions[harness], harness, fresh }, text });
  }
  desk.onHello = () => {
    if (desk.connections === 1) turn("one", mode === "update" ? "bg:1800" : mode === "harness" ? "slow:3500" : "slow:1800", true);
    else turn("two", "follow-up");
  };
  const direct = mode === "harness";
  const child = fork(join(root, direct ? MAIN : "services/box/src/runtime/launcher.ts"), direct ? ["run"] : [], { env, silent: true });
  writeFileSync(join(bin, "ss"), `#!/bin/sh
echo '0 0 10.0.0.2:5555 1.1.1.1:443 users:(("node",pid=${child.pid},fd=9)) lastsnd:1780 lastrcv:1728 lastack:1728'
`, { mode: 0o755 });
  let log = "";
  child.stderr!.on("data", (buf) => { log += buf; });
  t.after(async () => {
    if (child.exitCode === null && !child.signalCode) {
      const exit = once(child, "exit");
      child.kill();
      await exit;
    }
    if (!t.passed) t.diagnostic(log);
    gateway.closeAllConnections();
    gateway.close();
    await desk.close();
    rmSync(home, { recursive: true, force: true });
  });
  const until = (phase: Report["phase"]) => desk.until(phase, () => reports.some((r) => r.phase === phase));
  await desk.until("started", () => desk.of("one").some((f) => f.t === "started"));
  return { desk, reports, until, turn, home, child, codex, claude, box, target, doorbellPort, resume, issued: () => sessionsIssued, connections, asRoot: () => readFileSync(asRoot, "utf8").trim().split("\n") };
}

test("a managed launcher retries a failed startup lease and keeps its session out of the CLI", async t => {
  const { desk, home, until, doorbellPort, resume, issued } = await machine(t, "session");
  await until("current");
  resume();
  const ring = await fetch("http://127.0.0.1:" + doorbellPort + "/doorbell", { method: "POST", body: "{}" });
  assert.equal(ring.status, 202);
  await desk.until("renewal", () => desk.frames.some(frame => frame.t === "renew" && frame.token.endsWith(".renewed")));
  await desk.until("session reply", () => !!desk.finished("one"));
  assert.equal(desk.connections, 1);
  assert.equal(issued(), 2);
  assert.equal(desk.finished("one")!.outcome.kind, "done");
  const logged = readFileSync(join(home, "claude.log"), "utf8");
  assert.match(logged, /local-[a-f0-9]{64}/);
  assert.doesNotMatch(logged, /bkl1\.|bks1\.|test-claude|test-tools/);
});

test("a managed launcher refused at startup starts the box as soon as a ring brings it a session", async t => {
  let rangAt = 0;
  const { desk } = await machine(t, "session", {
    onRefusal: (port) => void setTimeout(() => {
      rangAt = Date.now();
      void fetch("http://127.0.0.1:" + port + "/doorbell", { method: "POST", body: "{}" });
    }, 200),
  });
  const waited = Date.now() - rangAt;
  assert.ok(waited < 3_000, `the first turn started ${waited} ms after the ring`);
  await desk.until("the reply", () => !!desk.finished("one"));
  assert.equal(desk.connections, 1);
});

test("a machine whose session ran out in its sleep is back on the link with a new one before any doorbell", async t => {
  const { desk, resume } = await machine(t, "session");
  await desk.until("the first turn", () => !!desk.finished("one"));
  desk.sleep();
  await desk.until("the end of the link", () => !desk.connected);
  desk.token = "the next session";
  resume();
  await desk.until("the link", () => desk.connections === 2, 700);
  await desk.until("its hello", () => desk.frames.filter(frame => frame.t === "hello").length === 2);
  assert.equal(desk.frames.findLast(frame => frame.t === "hello")!.resumed, true);
});

test("a launcher and its box close the connection after each answer, as a sleep would leave an open one dead", async (t) => {
  const { desk, until, connections } = await machine(t, "session");
  await until("current");
  await desk.until("the first turn", () => !!desk.finished("one"));
  assert(connections.length >= 4, `${connections.length} requests`);
  assert.deepEqual([...new Set(connections)], ["close"]);
});

test("a managed box ends what its launcher keeps open before it says that the machine may sleep", async (t) => {
  const { desk, asRoot } = await machine(t, "session");
  await desk.until("the first turn", () => !!desk.finished("one"));
  desk.send({ t: "rest" });
  await desk.until("rested", () => desk.frames.some((frame) => frame.t === "rested"));
  assert.deepEqual(asRoot().filter((line) => line.includes("ss -K")), ["-n ss -K -tn src 10.0.0.2:5555 dst 1.1.1.1:443"]);
});

test("box downloads during work and switches only after the autonomous result and journal acks", async (t) => {
  const { desk, until, reports, box, home } = await machine(t, "update");
  const withKey = () => readFileSync(join(home, ".local/bin/with-key"), "utf8");
  await until("waiting");
  assert.match(withKey(), /\/runtime\/base\/services\/box\/src\/withkey\.ts' "\$@"$/m);
  assert.equal(desk.connections, 1);
  await desk.until("foreground", () => !!desk.finished("one"));
  desk.ack = false;
  await desk.until("background", () => desk.frames.some((f) => f.t === "finished" && f.turn.startsWith("own:")));
  assert(!desk.frames.some((f) => f.t === "retire"));
  desk.ack = true;
  const seq = Math.max(...desk.frames.map((f) => "seq" in f ? f.seq : 0));
  desk.send({ t: "ack", seq });
  await until("current");
  await desk.until("follow-up", () => !!desk.finished("two"));
  assert.equal(desk.connections, 2);
  assert.equal(desk.finished("one")!.outcome.kind, "done");
  assert.equal(desk.finished("two")!.outcome.kind, "done");
  assert.match(desk.finished("two")!.reply, /[23] in session/);
  assert.equal(reports.at(-1)!.box, version);
  assert.equal(JSON.parse(readFileSync(join(box, "runtime/state.json"), "utf8")).previous.box, base);
  assert.match(withKey(), /\/runtime\/slots\/box-[0-9a-f]{64}\/services\/box\/src\/withkey\.ts' "\$@"$/m);
});

test("a superseded release is discarded before the box retires", async (t) => {
  const { desk, until, reports, target, turn } = await machine(t, "broken");
  await until("waiting");
  target.revision = 2;
  target.box = { version: base, digest: "0".repeat(64) };
  await until("current");
  assert.equal(desk.connections, 1);
  assert.equal(reports.at(-1)!.revision, 2);
  assert(!reports.some((r) => r.phase === "switching"));
  turn("two", "same box");
  await desk.until("follow-up", () => !!desk.finished("two"));
  assert.match(desk.finished("two")!.reply, /2 in session/);
});

test("a broken trial rolls back before accepting a queued follow-up", async (t) => {
  const { desk, until, reports, box } = await machine(t, "broken");
  await until("rolled-back");
  await desk.until("follow-up", () => !!desk.finished("two"));
  assert.equal(desk.finished("one")!.outcome.kind, "done");
  assert.match(desk.finished("two")!.reply, /2 in session/);
  assert.equal(reports.at(-1)!.box, base);
  assert.equal(JSON.parse(readFileSync(join(box, "runtime/state.json"), "utf8")).rejected, 1);
});

test("a bad checksum never stops the active box", async (t) => {
  const { desk, until, turn } = await machine(t, "corrupt");
  await until("failed");
  await desk.until("done", () => !!desk.finished("one"));
  turn("two", "still here");
  await desk.until("follow-up", () => !!desk.finished("two"));
  assert.match(desk.finished("two")!.reply, /2 in session/);
  assert.equal(desk.connections, 1);
});

/** Another version of a stand-in at `path`, beside the module that it imports. */
function release(cli: string, path: string, old: string, now: string) {
  copyFileSync(join(import.meta.dirname, "fake-chat.mjs"), join(path, "../fake-chat.mjs"));
  writeFileSync(path, readFileSync(cli, "utf8").replaceAll(old, now), { mode: 0o700 });
}

test("a Codex-only update refreshes the catalog and resumes the thread while Claude works", async (t) => {
  const { desk, child, codex, claude, home, box, turn } = await machine(t, "harness");
  turn("first", "hello", true, "codex");
  await desk.until("codex", () => !!desk.finished("first"));
  const slot = join(box, "runtime/slots/codex-new");
  mkdirSync(slot, { recursive: true });
  const path = join(slot, "codex.mjs");
  release(codex, path, "gpt-6.3-astra", "new-model");
  let applied = false;
  child.on("message", (msg: Answer) => {
    if (msg.t === "confirm") child.send({ t: "approve", revision: msg.revision });
    if (msg.t === "applied") applied = true;
  });
  child.send({ t: "offer", offer: { box: false, changed: ["codex"], paths: { claude, codex: path }, revision: 2 } });
  await desk.until("catalog", () => applied && desk.frames.some((f) => f.t === "models" && JSON.stringify(f).includes("new-model")));
  assert.equal(readlinkSync(join(home, ".local/bin/codex")), path);
  assert(!desk.finished("one"));
  turn("next", "again", false, "codex");
  await desk.until("resumed", () => !!desk.finished("next"));
  assert.match(desk.finished("next")!.reply, /turn 2/);
  await desk.until("claude", () => !!desk.finished("one"));
  assert.equal(desk.finished("one")!.outcome.kind, "done");
  const second = join(home, "claude.mjs");
  release(claude, second, "Sonnet 5.5", "New Sonnet");
  applied = false;
  child.send({ t: "offer", offer: { box: false, changed: ["claude"], paths: { claude: second, codex: path }, revision: 3 } });
  await desk.until("Claude catalog", () => applied && desk.frames.some((f) => f.t === "models" && JSON.stringify(f).includes("New Sonnet")));
  turn("other", "follow-up");
  await desk.until("Claude resumed", () => !!desk.finished("other"));
  assert.match(desk.finished("other")!.reply, /2 in session/);
  assert.equal(desk.connections, 1);
});

test("a shell runs the CLIs the box runs, unless the owner put their own there", (t) => {
  const home = mkdtempSync(join(tmpdir(), "runtime-shell-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const runtime = join(home, ".agents/box/runtime");
  const slot = (name: string) => join(runtime, "slots", name);
  const link = (id: string) => join(home, ".local/bin", id);

  linkShellClis(home, runtime, { claude: "/opt/image/claude", codex: slot("codex-1/codex") });
  assert.throws(() => readlinkSync(link("claude")), /ENOENT/);
  assert.equal(readlinkSync(link("codex")), slot("codex-1/codex"));

  symlinkSync(join(home, ".local/share/claude/versions/9.9.9"), link("claude"));
  linkShellClis(home, runtime, { claude: slot("claude-2/claude"), codex: slot("codex-2/codex") });
  assert.equal(readlinkSync(link("claude")), join(home, ".local/share/claude/versions/9.9.9"));
  assert.equal(readlinkSync(link("codex")), slot("codex-2/codex"));

  rmSync(link("codex"));
  writeFileSync(link("codex"), "the owner's own");
  linkShellClis(home, runtime, { claude: slot("claude-2/claude"), codex: slot("codex-3/codex") });
  assert.equal(readFileSync(link("codex"), "utf8"), "the owner's own");
});
