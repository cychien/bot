// The Desk's pure rules: what the owner said, where a turn goes, how it advances, when Sprites are rung, when schedules
// fire, and the frames on the wire. Every expected value is written out by hand.
import { describe, expect, it } from "vitest";
import {
  type Project,
  type Session,
  type Turn,
  advance,
  busy,
  doorbellUrl,
  isOrigin,
  keepSteps,
  limitedUntil,
  NOTHING_SHOWN,
  plan,
  reach,
  resendOnHello,
  said,
} from "../src/model";
import { type Schedule, cronProblem, dueFire, fireTurnId, nextFire, startOfDay, wall, zoned } from "../src/schedule";
import { attachmentProblem } from "../src/clientwire";
import { parseBoxFrame, parseDeskFrame } from "../src/wire";

const TPE = "Asia/Taipei";
const T0 = Date.UTC(2026, 11, 7, 1, 0);

const project: Project = { name: "brew-site", chat: 1001, topic: 70, sprite: "brew-site", current: null, lastActivityAt: null, label: null, job: null, state: null };
const session = (id: string, projectName = "brew-site"): Session => ({ id, project: projectName, createdAt: 0, lastTurnAt: 0, fresh: false });
const turn = (id: string, s: string, state: Turn["state"], queuedAt: number): Turn => ({
  id,
  session: s,
  project: "brew-site",
  text: id,
  message: null,
  state,
  outcome: null,
  reply: null,
  usage: null,
  queuedAt,
  startedAt: null,
  finishedAt: null,
  shown: NOTHING_SHOWN,
  steps: [],
});

describe("said", () => {
  it("takes the bot's commands, with or without @bot, and passes everything else through verbatim", () => {
    expect(said("/new")).toEqual({ kind: "command", command: { kind: "new" } });
    expect(said("/stop@justincy_bot")).toEqual({ kind: "command", command: { kind: "stop" } });
    expect(said(" /status ")).toEqual({ kind: "command", command: { kind: "status" } });
    expect(said("/usage")).toEqual({ kind: "command", command: { kind: "usage" } });
    expect(said("/project")).toEqual({ kind: "command", command: { kind: "project", command: { kind: "list" } } });
    expect(said("/project list")).toEqual({ kind: "command", command: { kind: "project", command: { kind: "list" } } });
    expect(said("/project new x").kind === "command" && said("/project new x")).toMatchObject({ command: { kind: "help" } });
    expect(said("/cron list")).toEqual({ kind: "command", command: { kind: "cron", command: { kind: "list" } } });
    expect(said("/cron rm ab12")).toEqual({ kind: "command", command: { kind: "cron", command: { kind: "remove", id: "ab12" } } });
    expect(said("/cron add 0 9 * * 1-5 check  the\nsearch console")).toEqual({
      kind: "command",
      command: { kind: "cron", command: { kind: "add", cron: "0 9 * * 1-5", text: "check  the\nsearch console" } },
    });
    expect(said("/cron add 0 9 * * *")).toMatchObject({ command: { kind: "help" } });
    expect(said("/cron")).toMatchObject({ command: { kind: "help" } });
    expect(said("/auto fix the build")).toEqual({ kind: "prompt", text: "/auto fix the build" });
    expect(said("/newer")).toEqual({ kind: "prompt", text: "/newer" });
    expect(said("please /stop that")).toEqual({ kind: "prompt", text: "please /stop that" });
  });
});

describe("routing and delivery", () => {
  it("a reply picks its session, else the current one continues, else a new one starts", () => {
    const a = session("a");
    const c = session("c");
    expect(plan(project, a, c, "n", 5)).toEqual({ kind: "continue", session: a });
    expect(plan(project, session("x", "other"), c, "n", 5)).toEqual({ kind: "continue", session: c });
    expect(plan(project, null, c, "n", 5)).toEqual({ kind: "continue", session: c });
    expect(plan(project, null, null, "n", 5)).toEqual({ kind: "start", session: { id: "n", project: "brew-site", createdAt: 5, lastTurnAt: 5, fresh: true } });
  });

  it("reach: the limit first, then the link, then the doorbell no more than every 15 s", () => {
    expect(reach(true, null, 1000, 999)).toEqual({ kind: "limited", until: 1000 });
    expect(reach(true, null, 1000, 1000)).toEqual({ kind: "send" });
    expect(reach(false, null, null, 0)).toEqual({ kind: "ring", ringAgain: true });
    expect(reach(false, 0, null, 14_999)).toEqual({ kind: "ring", ringAgain: false });
    expect(reach(false, 0, null, 15_000)).toEqual({ kind: "ring", ringAgain: true });
  });

  it("advance only moves a turn forward, so a resent frame is a no-op", () => {
    const sent = turn("t", "s", "sent", 0);
    const accepted = advance(sent, { t: "accepted", seq: 1, turn: "t" });
    expect(accepted.state).toBe("accepted");
    const started = advance(accepted, { t: "started", seq: 2, turn: "t", session: "s", at: 7 });
    expect([started.state, started.startedAt]).toEqual(["started", 7]);
    expect(advance(started, { t: "accepted", seq: 1, turn: "t" })).toBe(started);
    const finished = advance(started, { t: "finished", seq: 3, turn: "t", outcome: { kind: "done" }, reply: "r", usage: null, at: 9 });
    expect([finished.state, finished.outcome, finished.reply, finished.finishedAt]).toEqual(["finished", { kind: "done" }, "r", 9]);
    expect(advance(finished, { t: "finished", seq: 4, turn: "t", outcome: { kind: "error", message: "x" }, reply: "", usage: null, at: 10 })).toBe(finished);
    expect(advance(turn("q", "s", "queued", 0), { t: "started", seq: 1, turn: "q", session: "s", at: 3 }).state).toBe("started");
  });

  it("on hello: each session's sent turn again, or its oldest queued one when nothing of it is on the wire", () => {
    const turns = [
      turn("a2", "a", "queued", 3),
      turn("a1", "a", "sent", 2),
      turn("b1", "b", "accepted", 1),
      turn("b2", "b", "queued", 4),
      turn("c1", "c", "finished", 0),
      turn("c2", "c", "queued", 5),
      turn("c3", "c", "queued", 6),
    ];
    expect(resendOnHello(turns).map((t) => t.id)).toEqual(["a1", "c2"]);
    expect(resendOnHello([])).toEqual([]);
  });

  it("busy means a turn the box holds", () => {
    expect(busy([turn("a", "s", "queued", 0), turn("b", "s", "finished", 0)])).toBe(false);
    for (const state of ["sent", "accepted", "started"] as const) expect(busy([turn("a", "s", state, 0)])).toBe(true);
  });

  it("the usage limit's end, or an hour out when unknown or already past", () => {
    expect(limitedUntil({ kind: "limited", until: 5000 }, 1000)).toBe(5000);
    expect(limitedUntil({ kind: "limited", until: 1000 }, 1000)).toBe(1000 + 3600_000);
    expect(limitedUntil({ kind: "limited", until: null }, 1000)).toBe(1000 + 3600_000);
    expect(limitedUntil({ kind: "done" }, 1000)).toBeNull();
  });

  it("a doorbell rings only https://http--<sprite>--default--<SPRITES_ORG>.sprites.app", () => {
    expect(doorbellUrl("brew-site", "bot-979")).toBe("https://http--brew-site--default--bot-979.sprites.app");
    expect(doorbellUrl("x", "0")).toBe("https://http--x--default--0.sprites.app");
    expect(doorbellUrl("p".repeat(39), "bot-979")).toBe(`https://http--${"p".repeat(39)}--default--bot-979.sprites.app`);
    for (const [sprite, org] of [
      ["brew-site", ""],
      ["brew-site", "ABC"],
      ["brew-site", "bot-"],
      ["brew--site", "bot-979"],
      ["brew-site", "bot--979"],
      ["brew-site--default--evil", "bot-979"],
      ["p".repeat(40), "bot-979"],
      ["brew-site", "abc.attacker.example"],
      ["brew-site", "abc/x"],
      ["", "abc"],
      ["-brew", "abc"],
      ["brew-", "abc"],
      ["Brew", "abc"],
      ["attacker.example/x", "abc"],
      ["user@attacker", "abc"],
    ] as const) {
      expect(doorbellUrl(sprite, org), `${sprite} ${org}`).toBeNull();
    }
  });

  it("a hello's URL counts only when it is exactly the Sprite's origin", () => {
    const origin = "https://http--brew-site--default--bot-979.sprites.app";
    for (const url of [origin, `${origin}/`, "https://HTTP--BREW-SITE--DEFAULT--BOT-979.sprites.app/", `${origin}:443`]) {
      expect(isOrigin(url, origin), url).toBe(true);
    }
    for (const url of [
      "https://brew-site-xyz.sprites.app",
      "https://http--brew-site--default--bot-9790.sprites.app",
      "https://brew--brew-site--default--bot-979.sprites.app",
      "https://attacker.example",
      "http://http--brew-site--default--bot-979.sprites.app",
      "wss://http--brew-site--default--bot-979.sprites.app",
      "https://http--brew-site--default--bot-979.sprites.app.attacker.example",
      "https://evil.http--brew-site--default--bot-979.sprites.app",
      "https://http--brew-site--default--bot-979.sprites.app:8443",
      "https://user:pw@http--brew-site--default--bot-979.sprites.app",
      "https://http--brew-site--default--bot-979.sprites.app/doorbell",
      "https://http--brew-site--default--bot-979.sprites.app/?to=x",
      "https://http--brew-site--default--bot-979.sprites.app/#x",
      "",
      "not a url",
    ]) {
      expect(isOrigin(url, origin), url).toBe(false);
    }
  });

  it("keeps the newest five steps", () => {
    const step = (n: number) => ({ kind: "tool" as const, name: `T${n}`, summary: "" });
    expect(keepSteps([1, 2, 3, 4].map(step), [5, 6].map(step)).map((s) => s.kind === "tool" && s.name)).toEqual(["T2", "T3", "T4", "T5", "T6"]);
  });
});

describe("schedules", () => {
  it("parses cron's forms and names what is wrong", () => {
    expect(cronProblem("0 9 * jan mon")).toBeNull();
    expect(cronProblem("*/15 0-6,22 1 * 7")).toBeNull();
    expect(cronProblem("* * *")).toBe("a cron has 5 fields (minute hour day month weekday); this has 3");
    expect(cronProblem("61 * * * *")).toBe("minute: 61 is outside 0-59");
    expect(cronProblem("*/0 * * * *")).toBe('minute: step "0" must be a positive number');
    expect(cronProblem("5-1 * * * *")).toBe("minute: range 5-1 runs backwards");
    expect(cronProblem("x * * * *")).toBe('minute: "x" is not a number');
    expect(cronProblem("0 24 * * *")).toBe("hour: 24 is outside 0-23");
  });

  it("the next fire is strictly after, in the Desk's zone", () => {
    expect(nextFire("0 9 * * *", TPE, T0)).toBe(Date.UTC(2026, 11, 8, 1, 0));
    expect(nextFire("0 9 * * *", TPE, T0 - 1)).toBe(T0);
    expect(nextFire("*/15 * * * *", "UTC", Date.UTC(2026, 11, 7, 10, 7))).toBe(Date.UTC(2026, 11, 7, 10, 15));
    expect(nextFire("30 8 * * 1-5", TPE, Date.UTC(2026, 11, 12, 1, 0))).toBe(Date.UTC(2026, 11, 14, 0, 30));
    expect(nextFire("0 0 * * 7", "UTC", T0)).toBe(Date.UTC(2026, 11, 13, 0, 0));
    expect(nextFire("0 0 13 * 5", "UTC", T0)).toBe(Date.UTC(2026, 11, 11, 0, 0));
    expect(nextFire("0 0 * dec *", "UTC", Date.UTC(2026, 11, 31, 23, 59))).toBe(Date.UTC(2027, 11, 1, 0, 0));
    expect(nextFire("0 0 30 2 *", "UTC", T0)).toBe(Infinity);
  });

  it("the due fire is the latest since the last one, so missed fires collapse into one run", () => {
    const daily: Schedule = { id: "s1", cron: "0 9 * * *", text: "report", project: "brew-site", lastFiredAt: null, createdAt: T0 };
    expect(dueFire(daily, TPE, Date.UTC(2026, 11, 8, 0, 59))).toBeNull();
    expect(dueFire(daily, TPE, Date.UTC(2026, 11, 8, 1, 0))).toBe(Date.UTC(2026, 11, 8, 1, 0));
    const fired = { ...daily, lastFiredAt: Date.UTC(2026, 11, 8, 1, 0) };
    expect(dueFire(fired, TPE, Date.UTC(2026, 11, 8, 5, 0))).toBeNull();
    expect(dueFire(fired, TPE, Date.UTC(2026, 11, 11, 3, 0))).toBe(Date.UTC(2026, 11, 11, 1, 0));
    const monthly: Schedule = { ...daily, cron: "0 0 1 * *", createdAt: Date.UTC(2026, 0, 1, 0, 0) };
    expect(dueFire(monthly, "UTC", T0)).toBe(Date.UTC(2026, 11, 1, 0, 0));
    const everyMinute: Schedule = { ...daily, cron: "* * * * *", createdAt: Date.UTC(2026, 0, 1) };
    expect(dueFire(everyMinute, "UTC", T0 + 30_000)).toBe(T0);
    expect(fireTurnId(daily, 42)).toBe("cron:s1:42");
  });

  it("zones: wall clock, midnight, and a wall time back to an instant", () => {
    expect(wall(T0, TPE)).toEqual({ year: 2026, month: 12, day: 7, hour: 9, minute: 0, weekday: 1 });
    expect(startOfDay(T0, TPE)).toBe(Date.UTC(2026, 11, 6, 16, 0));
    expect(startOfDay(Date.UTC(2026, 11, 6, 15, 59), TPE)).toBe(Date.UTC(2026, 11, 5, 16, 0));
    expect(zoned("America/New_York", 2026, 7, 1, 12, 0)).toBe(Date.UTC(2026, 6, 1, 16, 0));
    expect(zoned("America/New_York", 2026, 1, 1, 12, 0)).toBe(Date.UTC(2026, 0, 1, 17, 0));
  });
});

const KEY = "att/brew-site/0b7d2c1e-6a49-4c8e-9a51-3f0e8d6b2a10/a b.png";

describe("attachment limits, checked before any upload", () => {
  const MB = 1024 * 1024;
  const files = (n: number, size = 1) => Array.from({ length: n }, (_, i) => ({ name: `f${i}.txt`, size }));
  it("lets through exactly 25 MB and ten files, and says why for a byte more or an eleventh file", () => {
    expect(attachmentProblem([{ name: "a.mov", size: 25 * MB }])).toBeNull();
    expect(attachmentProblem([{ name: "a.mov", size: 25 * MB + 1 }])).toBe("a.mov is over 25 MB.");
    expect(attachmentProblem(files(10))).toBeNull();
    expect(attachmentProblem(files(11))).toBe("A message holds at most 10 files.");
    expect(attachmentProblem([])).toBeNull();
  });
});

describe("wire", () => {
  it("the Desk's frames parse to themselves; anything else is null", () => {
    const frames = [
      { t: "turn", turn: "tg:1:2", session: { id: "s", fresh: true }, text: "hi" },
      { t: "turn", turn: "c:1", session: { id: "s", fresh: false }, text: "", attachments: [{ key: KEY, name: "a b.png", mime: "image/png", size: 3 }] },
      { t: "stop", session: "s" },
      { t: "ack", seq: 3 },
      { t: "welcome", limitedUntil: null },
      { t: "welcome", limitedUntil: 5 },
      { t: "land" },
      { t: "land-stop" },
    ];
    for (const f of frames) expect(parseDeskFrame(JSON.stringify(f))).toEqual(f);
    const turn = (attachments: unknown) => JSON.stringify({ t: "turn", turn: "c:1", session: { id: "s", fresh: true }, text: "x", attachments });
    const ref = { key: KEY, name: "a.png", mime: "image/png", size: 3 };
    for (const bad of [
      turn(null),
      turn([{ ...ref, key: "att/brew-site/x/a.png" }]),
      turn([{ ...ref, key: "other/brew-site/0b7d2c1e-6a49-4c8e-9a51-3f0e8d6b2a10/a.png" }]),
      turn([{ ...ref, size: 25 * 1024 * 1024 + 1 }]),
      turn([{ ...ref, name: "" }]),
      turn(Array.from({ length: 11 }, () => ref)),
    ]) {
      expect(parseDeskFrame(bad), bad).toBeNull();
    }
    for (const bad of ["", "nope", "[]", '{"t":"turn","turn":"","session":{"id":"s","fresh":true},"text":"x"}', '{"t":"ack","seq":-1}', '{"t":"ack","seq":1.5}', '{"t":"stop"}', '{"t":"other"}']) {
      expect(parseDeskFrame(bad)).toBeNull();
    }
  });

  it("a box's frames parse, steps and replies are cut to their limits, and malformed ones are null", () => {
    const hello = { t: "hello", v: 1, project: "p", sprite: "s", url: "https://u", hot: ["a"], repos: ["cychien/blog"] };
    expect(parseBoxFrame(JSON.stringify(hello))).toEqual(hello);
    expect(parseBoxFrame(JSON.stringify({ ...hello, hot: [1] }))).toBeNull();
    const { repos: _, ...older } = hello;
    expect(parseBoxFrame(JSON.stringify(older))).toEqual({ ...hello, repos: [] });
    expect(parseBoxFrame(JSON.stringify({ ...hello, repos: ["Cychien/Blog", "cychien/blog"] }))).toEqual({ ...hello, repos: ["cychien/blog"] });
    for (const repos of [["blog"], ["a/b/c"], [3], "cychien/blog", Array.from({ length: 51 }, (_, i) => `o/r${i}`)]) {
      expect(parseBoxFrame(JSON.stringify({ ...hello, repos }))).toBeNull();
    }
    const landed = { t: "landed", seq: 4, id: "e1", pr: "cychien/blog#12", text: "PR #12: fixed and pushed." };
    expect(parseBoxFrame(JSON.stringify(landed))).toEqual(landed);
    expect((parseBoxFrame(JSON.stringify({ ...landed, text: "y".repeat(5000) })) as { text: string }).text).toHaveLength(4096);
    for (const bad of [{ pr: "blog#12" }, { pr: "a/b#0" }, { pr: "a/b#1; rm -rf /" }, { text: "" }, { id: "" }, { seq: -1 }]) {
      expect(parseBoxFrame(JSON.stringify({ ...landed, ...bad }))).toBeNull();
    }
    const long = "x".repeat(5000);
    const progress = parseBoxFrame(JSON.stringify({ t: "progress", turn: "t", steps: [{ kind: "text", text: long }, { kind: "tool", name: "Bash", summary: "y".repeat(300) }] }));
    expect(progress).toEqual({ t: "progress", turn: "t", steps: [{ kind: "text", text: "x".repeat(4095) + "…" }, { kind: "tool", name: "Bash", summary: "y".repeat(199) + "…" }] });
    expect(parseBoxFrame(JSON.stringify({ t: "progress", turn: "t", steps: [{ kind: "image" }] }))).toBeNull();
    const usage = { apiEquivalentUsd: 0.1, inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheCreationTokens: 4, durationMs: 5 };
    const finished = { t: "finished", seq: 2, turn: "t", outcome: { kind: "limited", until: null }, reply: "r", usage, at: 9 };
    expect(parseBoxFrame(JSON.stringify(finished))).toEqual(finished);
    expect(parseBoxFrame(JSON.stringify({ ...finished, usage: { ...usage, durationMs: "5" } }))).toBeNull();
    expect(parseBoxFrame(JSON.stringify({ ...finished, outcome: { kind: "error" } }))).toBeNull();
    expect((parseBoxFrame(JSON.stringify({ ...finished, reply: "z".repeat(70_000) })) as { reply: string }).reply).toHaveLength(65_536);
    expect(parseBoxFrame(JSON.stringify({ t: "started", seq: 1, turn: "t", session: "s", at: 1 }))).toEqual({ t: "started", seq: 1, turn: "t", session: "s", at: 1 });
    expect(parseBoxFrame(JSON.stringify({ t: "accepted", seq: 1 }))).toBeNull();
    expect(parseBoxFrame('{"t":"leaving"}')).toEqual({ t: "leaving" });
  });
});
