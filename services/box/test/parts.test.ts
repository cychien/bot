// The journal, the hold policy, the doorbell's body, the configuration, and the Sprite service, each on its own.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { ConfigError, loadConfig } from "../src/config.ts";
import { type Entry, Journal, KEPT_TURNS } from "../src/journal.ts";
import { backoff, holdAction, warmHint } from "../src/link.ts";
import { spriteService } from "../src/service.ts";

const S = "11111111-1111-4111-8111-111111111111";

function dir(): string {
  return mkdtempSync(join(tmpdir(), "box-parts-"));
}

describe("journal", () => {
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
  const hold = { graceS: 60, processGraceS: 3600, doorbellPort: 8080 };
  const idle = { open: true, busy: false, unacked: 0, lastActivity: 0, rangAt: null, hungUpAt: null };

  test("an open, idle link hangs up exactly graceS after the last activity or ring, not a millisecond before", () => {
    assert.equal(holdAction(hold, idle, 59_999), "stay");
    assert.equal(holdAction(hold, idle, 60_000), "hang-up");
    assert.equal(holdAction(hold, { ...idle, rangAt: 30_000 }, 60_000), "stay");
    assert.equal(holdAction(hold, { ...idle, rangAt: 30_000 }, 90_000), "hang-up");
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
    assert.equal(warmHint(JSON.stringify({ warm: null })), null);
    assert.equal(warmHint(""), null);
    assert.equal(warmHint(JSON.stringify({ warm: { id: S } })), null);
    assert.equal(warmHint(JSON.stringify({ warm: { id: "x".repeat(201), fresh: true } })), null);
  });
});

describe("configuration", () => {
  const good = {
    sprite: "brew-site",
    url: "https://brew-site-abc.sprites.app",
    project: { name: "brew-site", dir: "brew-site" },
    desk: "wss://chat.example.workers.dev/v1/box/connect",
    tools: "https://tools.example.workers.dev/mcp",
    telemetry: "https://telemetry.example.workers.dev/otlp/v1/logs",
    gateway: "https://skills-gateway.example.workers.dev",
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
    assert.deepEqual(c.hold, { graceS: 60, processGraceS: 3600, doorbellPort: 8080 });
    assert.equal(c.botToken, "bot-1");
    assert.equal(c.desk.href, "wss://chat.example.workers.dev/v1/box/connect");
  });

  test("an api key and a partial hold are read as given", () => {
    const { config } = load({ ...good, modelAuth: { kind: "api-key", keyEnv: "CRON_KEY", baseUrl: null }, hold: { graceS: 30 } });
    assert.deepEqual(config().modelAuth, { kind: "api-key", keyEnv: "CRON_KEY", baseUrl: null });
    assert.deepEqual(config().hold, { graceS: 30, processGraceS: 3600, doorbellPort: 8080 });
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

describe("Sprite service", () => {
  test("runs the daemon in the project folder with its secrets, and routes the Sprite's URL to the doorbell", () => {
    const home = dir();
    writeFileSync(
      join(home, "config.json"),
      JSON.stringify({
        sprite: "brew-site",
        url: "https://brew-site-abc.sprites.app",
        project: { name: "brew-site", dir: "/home/sprite/brew-site" },
        desk: "wss://chat.example.workers.dev/v1/box/connect",
        tools: "https://tools.example.workers.dev/mcp",
        telemetry: "https://telemetry.example.workers.dev/otlp/v1/logs",
        gateway: "https://skills-gateway.example.workers.dev",
      }),
    );
    const config = loadConfig({ BOT_TOKEN: "bot-1" }, home);
    assert.deepEqual(spriteService("/usr/bin/node", "/opt/skills/services/box/src/main.ts", config, { BOT_TOKEN: "bot-1", CLAUDE_CODE_OAUTH_TOKEN: "oauth-1" }), [
      "sprite-env", "services", "create", "box", "--cmd", "/usr/bin/node", "--args", "/opt/skills/services/box/src/main.ts,run",
      "--dir", "/home/sprite/brew-site", "--env", "BOT_TOKEN=bot-1,CLAUDE_CODE_OAUTH_TOKEN=oauth-1", "--http-port", "8080", "--no-stream",
    ]);
    assert.throws(() => spriteService("node", "main.ts", config, { BOT_TOKEN: "bot-1" }), /CLAUDE_CODE_OAUTH_TOKEN is not set/);
    assert.throws(() => spriteService("node", "main.ts", config, { BOT_TOKEN: "a,b", CLAUDE_CODE_OAUTH_TOKEN: "o" }), /comma/);
  });
});
