// The journal, the hold policy, the doorbell's body, the configuration, and the Sprite service, each on its own.
import assert from "node:assert/strict";
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { Background, CPU_EVERY_MS, CPU_FLOOR_TICKS, treeTicks } from "../src/background.ts";
import { ConfigError, loadConfig } from "../src/config.ts";
import { type Entry, Journal, KEPT_TURNS } from "../src/journal.ts";
import { landEvent, landRepos } from "../src/land.ts";
import { backoff, holdAction, warmHint } from "../src/link.ts";
import { route } from "../src/harness/route.ts";
import type { Handoff } from "../../chat/src/wire.ts";

const S = "11111111-1111-4111-8111-111111111111";

function dir(): string {
  return mkdtempSync(join(tmpdir(), "box-parts-"));
}

describe("routing a turn", () => {
  const SEED: Handoff = { kind: "seed", messages: [], omitted: 0 };
  const DELTA: Handoff = { kind: "delta", messages: [], omitted: 0 };
  const on = (live: "claude" | "codex" | null, ...natives: ("claude" | "codex")[]) => ({ live, natives: new Set(natives) });

  test("sends to a live process on the turn's harness, and opens a new conversation or a known one where it is not live", () => {
    assert.deepEqual(route(on("codex", "claude", "codex"), "codex", null, false), { kind: "send" });
    assert.deepEqual(route(on(null), "codex", null, true), { kind: "open", resume: false });
    assert.deepEqual(route(on(null, "claude"), "claude", DELTA, false), { kind: "open", resume: true });
  });

  test("moves a conversation off a live process on another harness, once its target can carry it", () => {
    assert.deepEqual(route(on("claude", "claude"), "codex", SEED, false), { kind: "switch" });
    assert.deepEqual(route(on("claude", "claude", "codex"), "codex", DELTA, false), { kind: "switch" });
  });

  test("asks for a seed when the target would start a known conversation with nothing of it", () => {
    assert.deepEqual(route(on("claude", "claude"), "codex", null, false), { kind: "reseed" });
    assert.deepEqual(route(on(null, "claude"), "codex", DELTA, false), { kind: "reseed" });
    assert.deepEqual(route(on(null), "claude", null, false), { kind: "reseed" });
    assert.deepEqual(route(on(null), "claude", SEED, false), { kind: "open", resume: false });
  });
});

describe("journal", () => {
  test("never waits for the disk, which can take a second right after a wake, and has it keep all that was written", (t) => {
    const asked: (() => void)[] = [];
    t.mock.method(fs, "fsync", (_fd: number, done: () => void) => void asked.push(done));
    t.mock.method(fs, "fsyncSync", () => assert.fail("waited for the disk"));
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });
    const path = join(dir(), "journal.jsonl");
    const j = Journal.open(path);
    for (const turn of ["one", "two", "three"]) j.record({ k: "accepted", turn, session: S, at: 1 });
    assert.equal(Journal.open(path).turn("three"), "accepted");
    assert.equal(asked.length, 1);
    asked[0]!();
    assert.equal(asked.length, 2);
    asked[1]!();
    assert.equal(asked.length, 2);
  });

  test("keeps each harness's native session of a conversation, through a reopen and a compaction", () => {
    const path = join(dir(), "journal.jsonl");
    const j = Journal.open(path);
    j.record({ k: "session", session: S, at: 1 });
    j.record({ k: "native", session: S, harness: "codex", native: "0199-thread", at: 2 });
    j.record({ k: "session", session: "codex-first", at: 3, harness: "codex" });
    j.record({ k: "native", session: "codex-first", harness: "claude", native: "codex-first", at: 4 });
    j.compact();
    j.close();
    const again = Journal.open(path);
    assert.deepEqual([...again.nativesOf(S)], ["claude", "codex"]);
    assert.equal(again.native(S, "claude"), S);
    assert.equal(again.native(S, "codex"), "0199-thread");
    assert.deepEqual([...again.nativesOf("codex-first")], ["claude"]);
    assert.deepEqual(readFileSync(path, "utf8").trim().split("\n").map((l) => JSON.parse(l).k), ["session", "session", "native", "native", "acked"]);
  });

  test("replays turns, sessions, and unacked frames; ignores a torn last line", () => {
    const path = join(dir(), "journal.jsonl");
    const j = Journal.open(path);
    j.record({ k: "session", session: S, at: 1 });
    j.record({ k: "accepted", turn: "a", session: S, at: 2 });
    j.record({ k: "frame", frame: { t: "accepted", seq: 1, turn: "a" } });
    j.record({ k: "accepted", turn: "b", session: S, at: 3 });
    j.record({ k: "frame", frame: { t: "accepted", seq: 2, turn: "b" } });
    j.record({ k: "finished", turn: "a", at: 4 });
    j.record({ k: "acked", seq: 1 });
    j.close();
    writeFileSync(path, readFileSync(path, "utf8") + '{"k":"acked","se');
    const again = Journal.open(path);
    assert.equal(again.turn("a"), "finished");
    assert.equal(again.turn("b"), "accepted");
    assert.equal(again.turn("c"), null);
    assert.equal(again.hasSession(S), true);
    assert.equal(again.hasSession("other"), false);
    assert.deepEqual(again.unacked(), [{ t: "accepted", seq: 2, turn: "b" }]);
    assert.deepEqual(again.unfinished(), [{ turn: "b", session: S }]);
    assert.equal(again.nextSeq(), 3);
  });

  test("a torn last line is cut off at open, so the next record starts on its own line and survives the next open", () => {
    const path = join(dir(), "journal.jsonl");
    writeFileSync(path, JSON.stringify({ k: "session", session: S, at: 1 }) + "\n" + '{"k":"accepted","turn":"a","sess');
    const j = Journal.open(path);
    j.record({ k: "accepted", turn: "b", session: S, at: 2 });
    j.close();
    const again = Journal.open(path);
    assert.equal(again.turn("a"), null);
    assert.equal(again.turn("b"), "accepted");
    assert.equal(again.hasSession(S), true);
    assert.deepEqual(readFileSync(path, "utf8").split("\n"), [
      '{"k":"session","session":"11111111-1111-4111-8111-111111111111","at":1}',
      '{"k":"accepted","turn":"b","session":"11111111-1111-4111-8111-111111111111","at":2}',
      "",
    ]);
  });

  test("a whole last record without its newline was never acknowledged by record, so it is cut off too", () => {
    const path = join(dir(), "journal.jsonl");
    writeFileSync(path, '{"k":"accepted","turn":"a","session":"s","at":1}');
    const j = Journal.open(path);
    assert.equal(j.turn("a"), null);
    assert.equal(readFileSync(path, "utf8"), "");
  });

  test("a turn's durable finished frame is its finish: one write, replayed as finished and still owed to the Desk", () => {
    const path = join(dir(), "journal.jsonl");
    const j = Journal.open(path);
    j.record({ k: "accepted", turn: "a", session: S, at: 2 });
    j.record({ k: "frame", frame: { t: "finished", seq: 1, turn: "a", outcome: { kind: "done" }, reply: "ok", usage: null, at: 5 } });
    assert.equal(j.turn("a"), "finished");
    j.close();
    const again = Journal.open(path);
    assert.equal(again.turn("a"), "finished");
    assert.deepEqual(again.unfinished(), []);
    assert.deepEqual(again.unacked(), [{ t: "finished", seq: 1, turn: "a", outcome: { kind: "done" }, reply: "ok", usage: null, at: 5 }]);
  });

  test("an ack covers every frame up to it; a repeated or older ack changes nothing", () => {
    const j = Journal.open(join(dir(), "journal.jsonl"));
    for (const seq of [1, 2, 3]) j.record({ k: "frame", frame: { t: "accepted", seq, turn: `t${seq}` } });
    j.record({ k: "acked", seq: 2 });
    j.record({ k: "acked", seq: 2 });
    j.record({ k: "acked", seq: 1 });
    assert.deepEqual(j.unacked().map((f) => f.seq), [3]);
    assert.equal(j.nextSeq(), 4);
  });

  test("an empty journal starts at seq 1 with nothing to send", () => {
    const j = Journal.open(join(dir(), "journal.jsonl"));
    assert.equal(j.nextSeq(), 1);
    assert.deepEqual(j.unacked(), []);
    assert.deepEqual(j.unfinished(), []);
  });

  test("compaction keeps sessions, the newest turns, unacked frames, and the seq high-water mark", () => {
    const path = join(dir(), "journal.jsonl");
    const entries: Entry[] = [{ k: "session", session: S, at: 0 }];
    for (let i = 0; i < KEPT_TURNS + 5; i++) entries.push({ k: "accepted", turn: `t${i}`, session: S, at: i }, { k: "finished", turn: `t${i}`, at: i });
    entries.push({ k: "frame", frame: { t: "accepted", seq: 7, turn: "t0" } }, { k: "frame", frame: { t: "accepted", seq: 8, turn: "t1" } }, { k: "acked", seq: 7 });
    writeFileSync(path, entries.map((e) => JSON.stringify(e) + "\n").join(""));
    const j = Journal.open(path);
    j.compact();
    assert.equal(readFileSync(path, "utf8").trim().split("\n").length, 1 + KEPT_TURNS * 2 + 2);
    j.record({ k: "accepted", turn: "late", session: S, at: 9999 });
    j.close();
    const again = Journal.open(path);
    assert.equal(again.turn("t4"), null);
    assert.equal(again.turn("t5"), "finished");
    assert.equal(again.turn("late"), "accepted");
    assert.equal(again.hasSession(S), true);
    assert.deepEqual(again.unacked().map((f) => f.seq), [8]);
    assert.equal(again.nextSeq(), 9);
  });

  test("compaction with everything acked still never reuses a seq", () => {
    const path = join(dir(), "journal.jsonl");
    const j = Journal.open(path);
    j.record({ k: "frame", frame: { t: "accepted", seq: 1, turn: "a" } });
    j.record({ k: "acked", seq: 1 });
    j.compact();
    j.close();
    assert.equal(Journal.open(path).nextSeq(), 2);
  });
});

describe("hold policy", () => {
  const hold = { graceS: 60, processGraceS: 3600, doorbellPort: 8080, stuckS: 1800 };
  const idle = { open: true, pooled: false, busy: false, unacked: 0, lastActivity: 0, rangAt: null, hungUpAt: null };

  test("an open, idle link hangs up exactly graceS after the last activity or ring, not a millisecond before", () => {
    assert.equal(holdAction(hold, idle, 59_999), "stay");
    assert.equal(holdAction(hold, idle, 60_000), "hang-up");
    assert.equal(holdAction(hold, { ...idle, rangAt: 30_000 }, 60_000), "stay");
    assert.equal(holdAction(hold, { ...idle, rangAt: 30_000 }, 90_000), "hang-up");
  });

  test("the box leaves its link alone while the pool decides when the machine sleeps", () => {
    assert.equal(holdAction(hold, { ...idle, pooled: true }, 1e9), "stay");
    assert.equal(holdAction(hold, { ...idle, pooled: true, open: false }, 1e9), "stay");
    assert.equal(holdAction(hold, { ...idle, pooled: true, open: false, rangAt: 5 }, 1e9), "dial");
  });

  test("a turn in flight or frames not yet acked keep it open, and dial it when closed", () => {
    assert.equal(holdAction(hold, { ...idle, busy: true }, 1e9), "stay");
    assert.equal(holdAction(hold, { ...idle, unacked: 1 }, 1e9), "stay");
    assert.equal(holdAction(hold, { ...idle, open: false, busy: true }, 1e9), "dial");
    assert.equal(holdAction(hold, { ...idle, open: false, unacked: 2 }, 1e9), "dial");
  });

  test("closed, it dials for a ring after the last hang-up and stays down otherwise, hot processes or not", () => {
    const closed = { ...idle, open: false };
    assert.equal(holdAction(hold, closed, 10), "stay");
    assert.equal(holdAction(hold, { ...closed, rangAt: 5 }, 10), "dial");
    assert.equal(holdAction(hold, { ...closed, rangAt: 5, hungUpAt: 8 }, 10), "stay");
    assert.equal(holdAction(hold, { ...closed, rangAt: 8, hungUpAt: 8 }, 10), "stay");
    assert.equal(holdAction(hold, { ...closed, rangAt: 9, hungUpAt: 8 }, 10), "dial");
  });

  test("backoff doubles from 0.5 s to 30 s with a fifth of jitter either way", () => {
    const middle = () => 0.5;
    assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8, 20].map((a) => backoff(a, middle)), [500, 1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
    assert.equal(backoff(1, () => 0), 400);
    assert.equal(backoff(7, () => 1), 36000);
  });

  test("the doorbell's body names a session to warm, or nothing", () => {
    assert.deepEqual(warmHint(JSON.stringify({ warm: { id: S, fresh: true } })), { id: S, fresh: true });
    assert.deepEqual(warmHint(JSON.stringify({ warm: { id: S, fresh: false, harness: "codex" } })), { id: S, fresh: false, harness: "codex" });
    assert.equal(warmHint(JSON.stringify({ warm: { id: S, fresh: true, harness: "unknown" } })), null);
    assert.equal(warmHint(JSON.stringify({ warm: null })), null);
    assert.equal(warmHint(""), null);
    assert.equal(warmHint(JSON.stringify({ warm: { id: S } })), null);
    assert.equal(warmHint(JSON.stringify({ warm: { id: "x".repeat(201), fresh: true } })), null);
  });
});

describe("configuration", () => {
  const good = {
    sprite: "brew-site",
    url: "https://http--brew-site--default--bot-979.sprites.app",
    project: { name: "brew-site", dir: "brew-site" },
    desk: "wss://chat.example.workers.dev/v1/box/connect",
    tools: "https://tools.example.workers.dev/mcp",
    telemetry: "https://telemetry.example.workers.dev/otlp/v1/logs",
    gateway: "https://gateway.example.workers.dev",
  };

  function load(value: unknown, env: NodeJS.ProcessEnv = { BOT_TOKEN: "bot-1" }) {
    const home = dir();
    writeFileSync(join(home, "config.json"), JSON.stringify(value));
    return { home, config: () => loadConfig(env, home) };
  }

  test("a minimal file gets the subscription, claude on PATH, and the default hold; relative dirs resolve from home", () => {
    const { home, config } = load(good);
    const c = config();
    assert.equal(c.project.dir, join(home, "brew-site"));
    assert.equal(c.claude, "claude");
    assert.deepEqual(c.modelAuth, { kind: "subscription" });
    assert.deepEqual(c.hold, { graceS: 60, processGraceS: 3600, doorbellPort: 8080, stuckS: 1800 });
    assert.equal(c.botToken, "bot-1");
    assert.equal(c.desk.href, "wss://chat.example.workers.dev/v1/box/connect");
    assert.equal(c.spriteEnv, null);
    assert.equal(load({ ...good, spriteEnv: "/.sprite/bin/sprite-env" }).config().spriteEnv, "/.sprite/bin/sprite-env");
  });

  test("land runs the land.py of this box's own checkout with python3, and reads runner.json beside the box's home", () => {
    const { home, config } = load(good);
    const { command, runnerJson } = config().land;
    assert.equal(command[0], "python3");
    assert.ok(command[1]!.endsWith("/skills/shared/land/scripts/land.py") && existsSync(command[1]!), command[1]);
    assert.equal(runnerJson, join(home, "..", "land", "runner.json"));
    assert.equal(loadConfig({ BOT_TOKEN: "bot-1", LAND_HOME: "/x/land" }, home).land.runnerJson, "/x/land/runner.json");
  });

  test("an api key and a partial hold are read as given", () => {
    const { config } = load({ ...good, modelAuth: { kind: "api-key", keyEnv: "CRON_KEY", baseUrl: null }, hold: { graceS: 30 } });
    assert.deepEqual(config().modelAuth, { kind: "api-key", keyEnv: "CRON_KEY", baseUrl: null });
    assert.deepEqual(config().hold, { graceS: 30, processGraceS: 3600, doorbellPort: 8080, stuckS: 1800 });
  });

  test("supports local CLI authentication without a provider key setting", () => {
    assert.deepEqual(load({ ...good, modelAuth: { kind: "native" } }).config().modelAuth, { kind: "native" });
  });

  test("each problem names its field", () => {
    const cases: [unknown, NodeJS.ProcessEnv, RegExp][] = [
      [good, {}, /BOT_TOKEN/],
      [{ ...good, desk: "ws://chat.example.workers.dev/v1/box/connect" }, { BOT_TOKEN: "b" }, /desk must be wss:/],
      [{ ...good, tools: "http://tools.example.workers.dev/mcp" }, { BOT_TOKEN: "b" }, /tools must be https:/],
      [{ ...good, sprite: "Brew Site" }, { BOT_TOKEN: "b" }, /sprite must be lowercase/],
      [{ ...good, project: { name: "brew-site" } }, { BOT_TOKEN: "b" }, /project.dir/],
      [{ ...good, hold: { graceS: 0 } }, { BOT_TOKEN: "b" }, /hold.graceS/],
      [{ ...good, modelAuth: { kind: "magic" } }, { BOT_TOKEN: "b" }, /modelAuth.kind/],
      [{ ...good, modelAuth: { kind: "api-key", keyEnv: "lower" } }, { BOT_TOKEN: "b" }, /modelAuth.keyEnv/],
      [[], { BOT_TOKEN: "b" }, /config must be an object/],
    ];
    for (const [value, env, message] of cases) assert.throws(() => load(value, env).config(), (e: Error) => e instanceof ConfigError && message.test(e.message));
    assert.throws(() => loadConfig({ BOT_TOKEN: "b" }, dir()), /cannot read/);
  });

  test("plain ws and http are allowed to this machine only", () => {
    const { config } = load({ ...good, desk: "ws://127.0.0.1:8787/v1/box/connect", tools: "http://localhost:8788/mcp" });
    assert.equal(config().desk.href, "ws://127.0.0.1:8787/v1/box/connect");
  });
});

describe("land", () => {
  test("a drain's line is an event only when it is a land object with an id, a kind, a pull request, and text", () => {
    const line = (land: unknown) => JSON.stringify({ land });
    const good = { id: "e1", kind: "started", pr: "cychien/site#12", text: "cychien/site#12: started" };
    assert.deepEqual(landEvent(line(good)), { t: "landed", ...good });
    assert.deepEqual(landEvent(line({ ...good, kind: "merged", session: "s-1" })), { t: "landed", ...good, kind: "merged", session: "s-1" });
    for (const bad of [{ id: "" }, { kind: 3 }, { pr: "site#12" }, { pr: "a/b#1 x" }, { text: "" }, { session: "" }, { session: 7 }]) {
      assert.equal(landEvent(line({ ...good, ...bad })), null);
    }
    assert.equal(landEvent("a line that is not an event"), null);
    assert.equal(landEvent("null"), null);
    assert.equal(landEvent(JSON.stringify({ other: good })), null);
  });

  test("the hello's repositories are runner.json's, lowercase, sorted, once; none when it is missing or malformed", () => {
    const home = dir();
    const file = join(home, "runner.json");
    assert.deepEqual(landRepos(file), []);
    writeFileSync(file, "not json");
    assert.deepEqual(landRepos(file), []);
    writeFileSync(file, JSON.stringify({ repos: ["a/b"] }));
    assert.deepEqual(landRepos(file), []);
    writeFileSync(file, JSON.stringify({ repos: { "B/x": "/1", "a/y": "/2", "b/X": "/3", "no slash": "/4" } }));
    assert.deepEqual(landRepos(file), ["a/y", "b/x"]);
    const many = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`o/r${i}`, "/w"]));
    writeFileSync(file, JSON.stringify({ repos: many(50) }));
    assert.equal(landRepos(file).length, 50);
    writeFileSync(file, JSON.stringify({ repos: many(51) }));
    assert.deepEqual(landRepos(file), []);
  });
});

describe("background tasks", () => {
  const bash = (id: string, command: string) => ({ type: "assistant" as const, content: [{ type: "tool_use" as const, id, name: "Bash", input: { command } }], subagent: false });

  test("only a running task that is not a sentinel holds the Sprite, and only while something made progress in stuckMs", () => {
    let now = 1_000_000;
    let ticks = 10;
    const b = new Background(() => now);
    const cpu = () => ticks;
    assert.equal(b.holds(1, 60_000, cpu), false);
    b.see(bash("t1", "python3 ~/.agents/skills/sentinel/scripts/sentinel.py until -- gh pr checks 3"));
    b.see({ type: "tasks", tasks: ["b1"] });
    b.see({ type: "task", id: "b1", toolUseId: "t1" });
    assert.equal(b.holds(1, 60_000, cpu), false, "a sentinel only waits");
    b.see(bash("t2", "npm test"));
    b.see({ type: "tasks", tasks: ["b1", "b2"] });
    b.see({ type: "task", id: "b2", toolUseId: "t2" });
    assert.equal(b.holds(1, 60_000, cpu), true);
    now += 59_999;
    assert.equal(b.holds(1, 60_000, cpu), true, "the CPU read here is the first, so it is no progress yet");
    now += CPU_EVERY_MS;
    assert.equal(b.holds(1, 60_000, cpu), false, "no output and no CPU for stuckMs");
    ticks += CPU_FLOOR_TICKS - 1;
    now += CPU_EVERY_MS;
    assert.equal(b.holds(1, 60_000, cpu), false, "an idle server's timers are no progress");
    ticks += CPU_FLOOR_TICKS;
    now += CPU_EVERY_MS;
    assert.equal(b.holds(1, 60_000, cpu), true, "its processes worked");
    assert.equal(b.working(), true);
    b.see({ type: "tasks", tasks: ["b1"] });
    assert.equal(b.working(), false);
    assert.equal(b.holds(1, 60_000, cpu), false);
  });

  test("a process tree's CPU ticks count every descendant but a sentinel's, and not Claude Code's own, from /proc", () => {
    const proc = dir();
    const add = (pid: number, parent: number, ticks: number, command: string) => {
      mkdirSync(join(proc, String(pid)));
      writeFileSync(join(proc, String(pid), "stat"), `${pid} (a (b) c) S ${parent} 0 0 0 0 0 0 0 0 0 ${ticks} 1 0 0`);
      writeFileSync(join(proc, String(pid), "cmdline"), command.replaceAll(" ", "\0"));
    };
    add(10, 1, 100, "claude -p");
    add(11, 10, 20, "/bin/zsh -c npm test");
    add(12, 11, 300, "node jest");
    add(13, 10, 5, "/bin/zsh -c python3 sentinel.py until");
    add(14, 13, 7, "python3 sentinel.py until -- gh pr checks 3");
    add(15, 1, 999, "something else");
    assert.equal(treeTicks(10, proc), 21 + 301, "Claude Code's own ticks and a sentinel's shell are left out");
    assert.equal(treeTicks(99, proc), null);
    assert.equal(treeTicks(10, join(proc, "missing")), null);
  });
});
