import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { CODEX_SIGN_IN, type Step } from "../../chat/src/wire.ts";
import type { BoxConfig } from "../src/config.ts";
import { ClaudeHarness } from "../src/harness/claude.ts";
import { CodexHarness, UPSTREAM_BLOCKED, catalogOf } from "../src/harness/codex.ts";
import type { Harness, HarnessEvent, HarnessSession } from "../src/harness/harness.ts";
import type { MachineAuth } from "../src/machineauth.ts";

const FAKE = new URL("./fake-claude.mjs", import.meta.url).pathname;
const FAKE_CODEX = new URL("./fake-codex.mjs", import.meta.url).pathname;
const SESSION = "33333333-3333-4333-8333-333333333333";
const SECRET = "oauth-secret-never-emitted";
const ANSWER = "The checkout prices the cart, reserves stock, charges the card and writes the order. ".repeat(10).trim();

let root: string;

function config(): BoxConfig {
  return {
    sprite: "brew-site",
    url: new URL("http://127.0.0.1:9/"),
    project: { name: "brew-site", dir: join(root, "project") },
    desk: new URL("http://127.0.0.1:9/"),
    tools: new URL("http://127.0.0.1:9/mcp"),
    telemetry: new URL("http://127.0.0.1:9/otlp/v1/logs"),
    gateway: new URL("http://127.0.0.1:9/"),
    botToken: "bot-token-1",
    claude: FAKE,
    codex: FAKE_CODEX,
    modelAuth: { kind: "subscription" },
    hold: { graceS: 120, processGraceS: 3600, doorbellPort: 0, stuckS: 1800 },
    spriteEnv: null,
    home: join(root, "box"),
    land: { command: ["true"], runnerJson: join(root, "runner.json") },
    skit: ["true"],
    checkout: "/tmp",
  };
}

function env(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOME: root,
    FAKE_CLAUDE_STATE: join(root, "state"),
    FAKE_CLAUDE_LOG: join(root, "starts.jsonl"),
    FAKE_CODEX_STATE: join(root, "state"),
    FAKE_CODEX_LOG: join(root, "codex.jsonl"),
    FAKE_ANSWER: ANSWER,
    CLAUDE_CODE_OAUTH_TOKEN: SECRET,
  };
}

interface Case {
  make(): Harness;
  /** The replies to "hello" then "again" in one process. */
  replies: [string, string];
  /** It starts a turn by itself when background work ends. */
  ownTurns: boolean;
  /** Its catalog's model values. */
  models: string[];
  /** It names its sessions itself, so a resume needs that name. */
  names: boolean;
  /** The steps of the fake's "tool" turn. */
  toolSteps: unknown[];
  /** The harness's own name for the fake's "new work". */
  newWork: string;
  /** What becomes of a message offered to a turn that has no chance to read it before it ends. */
  late: "taken" | "left";
  /** A model it does not start on. */
  another: string;
  /** Its turn in flight goes on with a model picked meanwhile; another harness's next turn does. */
  switchesInTurn: boolean;
  /** It can move a running command to the background, so its turn reads on beside it. */
  movesCommands: boolean;
}

const HARNESSES: [string, Case][] = [
  [
    "claude",
    {
      make: () => new ClaudeHarness(config(), undefined, undefined, env()),
      replies: ["echo: hello (turn 1 of this process, 1 in session)", "echo: again (turn 2 of this process, 2 in session)"],
      ownTurns: true,
      models: ["default", "opus", "haiku"],
      names: false,
      toolSteps: [
        { kind: "tool", id: "t1", name: "Bash", summary: "git status", detail: "git status\ngit log" },
        { kind: "result", id: "t1", text: "clean", failed: false },
        { kind: "text", text: "echo: tool" },
      ],
      newWork: "Hologram",
      late: "taken",
      another: "opus",
      switchesInTurn: true,
      movesCommands: true,
    },
  ],
  [
    "codex",
    {
      make: () => new CodexHarness(config(), undefined, undefined, env()),
      replies: ["echo: hello (turn 1 of this process)", "echo: again (turn 2 of this process)"],
      ownTurns: false,
      models: ["gpt-6.3-astra", "gpt-6.2-astra"],
      names: true,
      toolSteps: [
        { kind: "tool", id: "c1", name: "Bash", summary: "git status", detail: "git status" },
        { kind: "result", id: "c1", text: "clean", failed: false },
        { kind: "text", text: "echo: tool (turn 1 of this process)" },
      ],
      newWork: "hologram render",
      late: "left",
      another: "gpt-6.2-astra",
      switchesInTurn: false,
      movesCommands: false,
    },
  ],
];

const opened: HarnessSession[] = [];

class Run {
  readonly events: HarnessEvent[] = [];
  readonly session: HarnessSession;
  constructor(harness: Harness, resume = false, native: string | null = null, machine: MachineAuth | null = null) {
    this.session = harness.open({ session: { id: SESSION, fresh: !resume }, resume, native, choice: { model: null, effort: null }, owner: null, machine }, (e) => this.events.push(e));
    opened.push(this.session);
  }
  native(): string | null {
    return (this.events.find((e) => e.t === "native") as { id: string } | undefined)?.id ?? null;
  }
  finished(turn: string) {
    return this.events.filter((e): e is Extract<HarnessEvent, { t: "finished" }> => e.t === "finished" && e.turn === turn);
  }
  /** The message `turn` was writing, as far as it got. */
  writing(turn: string): string {
    return this.events.findLast((e): e is Extract<HarnessEvent, { t: "delta" }> => e.t === "delta" && e.turn === turn)?.text ?? "";
  }
  steps(): Step[] {
    return this.events.flatMap((e) => (e.t === "progress" ? e.steps : []));
  }
  /** The messages it was offered and read: which turn read each, or that one became a turn. */
  read(): string[][] {
    return this.events.flatMap((e) => (e.t === "steered" ? [[e.turn, "in", e.target]] : e.t === "taken" ? [[e.turn, "next"]] : []));
  }
  /** A turn on `content` that runs a tool by now, with `messages` offered to it. */
  async working(content: string, messages: Record<string, string>): Promise<void> {
    this.session.send({ turn: "t1", content, choice: null });
    await this.until("work", () => this.events.some((e) => e.t === "started") && (content.startsWith("slow:") || this.steps().some((s) => s.kind === "tool") || this.writing("t1").startsWith("1 2 3 ")));
    for (const [turn, text] of Object.entries(messages)) this.session.steer!({ turn, content: text, choice: null });
  }
  async until(what: string, test: () => boolean, ms = 5000): Promise<void> {
    for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 10))) if (test()) return;
    assert.fail(`timed out waiting for ${what}: ${JSON.stringify(this.events)}`);
  }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "harness-"));
  for (const dir of ["project", "state", "box"]) mkdirSync(join(root, dir));
});

afterEach(async () => {
  await Promise.all(opened.splice(0).map((session) => session.close("now")));
  rmSync(root, { recursive: true, force: true });
});

for (const [name, the] of HARNESSES) {
  const make = the.make;
  describe(`the ${name} harness keeps the contract`, () => {
    it("starts the terminal in the session timezone without changing the next session", () => {
      const harness = make();
      const spec = { native: SESSION, choice: { model: null, effort: null }, owner: null, machine: null };
      const session = { id: SESSION, fresh: false };
      const local = () => harness.terminal({ ...spec, session }).env.TZ;
      const before = local();
      assert.equal(harness.terminal({ ...spec, session: { ...session, timezone: "Asia/Taipei" } }).env.TZ, "Asia/Taipei");
      assert.equal(local(), before);
    });

    it("opens a separate terminal with local provider settings and no resume arguments", () => {
      const local = { ...config(), modelAuth: { kind: "native" } as const };
      const provider = { CODEX_HOME: join(root, "codex"), CLAUDE_CONFIG_DIR: join(root, "claude"), ANTHROPIC_BASE_URL: "https://provider.example", OPENAI_BASE_URL: "https://provider.example/v1", OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: "https://logs.example" };
      const vars = { ...env(), ...provider };
      const harness = name === "claude" ? new ClaudeHarness(local, undefined, undefined, vars) : new CodexHarness(local, undefined, undefined, vars);
      const spec = harness.terminal({ session: { id: SESSION, fresh: true }, native: null, choice: { model: null, effort: null }, owner: null, machine: null });
      for (const [key, value] of Object.entries(provider)) assert.equal(spec.env[key], value);
      assert.equal(spec.cwd, local.project.dir);
      assert.equal(spec.env.BOT_TOKEN, local.botToken);
      assert.equal(spec.argv.some((arg) => arg === "--resume" || arg === "resume"), false);
    });

    it("says once that it started, before a turn that waited for that begins", async () => {
      const run = new Run(make());
      run.session.send({ turn: "t1", content: "hello", choice: null });
      await run.until("t1", () => run.finished("t1").length === 1);
      assert.equal(run.events.filter((e) => e.t === "ready").length, 1);
      assert.ok(run.events.findIndex((e) => e.t === "ready") < run.events.findIndex((e) => e.t === "started"));
      await run.session.close("wait");
    });

    it("finishes each sent turn exactly once, with its reply", async () => {
      const run = new Run(make());
      run.session.send({ turn: "t1", content: "hello", choice: null });
      await run.until("t1", () => run.finished("t1").length === 1);
      run.session.send({ turn: "t2", content: "again", choice: null });
      await run.until("t2", () => run.finished("t2").length === 1);
      await run.session.close("wait");
      assert.deepEqual(
        run.events.filter((e) => e.t === "started" || e.t === "finished" || e.t === "exited").map((e) => [e.t, "turn" in e ? e.turn : null, e.t === "finished" ? e.reply : null]),
        [
          ["started", "t1", null],
          ["finished", "t1", the.replies[0]],
          ["started", "t2", null],
          ["finished", "t2", the.replies[1]],
          ["exited", null, null],
        ],
      );
    });

    it("keeps the harness outcome when a new host request is declined and offers continuation when blocked", async () => {
      const run = new Run(make());
      try {
        run.session.send({ turn: "t1", content: "native interaction", choice: null });
        await run.until("t1", () => run.finished("t1").length === 1);
        assert.deepEqual(run.finished("t1").map(e => e.outcome), [{ kind: "done", nativeUnavailable: true }]);
        assert.match(run.finished("t1")[0]!.reply, /echo: native interaction/);
        assert.doesNotMatch(JSON.stringify(run.events), /do-not-publish-native-request/);
        run.session.send({ turn: "t2", content: "again", choice: null });
        await run.until("t2", () => run.finished("t2").length === 1);
        assert.deepEqual(run.finished("t2").map(e => e.outcome), [{ kind: "done" }]);
        run.session.send({ turn: "t3", content: "native interaction blocked", choice: null });
        await run.until("t3", () => run.finished("t3").length === 1);
        assert.deepEqual(run.finished("t3")[0]!.outcome, { kind: "native-required" });
        run.session.send({ turn: "t4", content: "native interaction failed", choice: null });
        await run.until("t4", () => run.finished("t4").length === 1);
        assert.deepEqual(run.finished("t4")[0]!.outcome, { kind: "error", message: "Job cancelled upstream", nativeUnavailable: true });
        assert.doesNotMatch(JSON.stringify(run.events), /do-not-publish-native-request/);
      } finally {
        await run.session.close("wait");
      }
    });

    it("finishes a turn interrupted when the process dies under it, and stopped when the owner stops it", async () => {
      const crashed = new Run(make());
      crashed.session.send({ turn: "t1", content: "die", choice: null });
      await crashed.until("exit", () => crashed.events.some((e) => e.t === "exited"));
      assert.deepEqual(crashed.finished("t1").map((e) => e.outcome), [{ kind: "interrupted" }]);

      const stopped = new Run(make());
      stopped.session.send({ turn: "t2", content: "slow:5000", choice: null });
      await stopped.until("started", () => stopped.events.some((e) => e.t === "started"));
      stopped.session.interrupt();
      await stopped.until("exit", () => stopped.events.some((e) => e.t === "exited"));
      assert.deepEqual(stopped.finished("t2").map((e) => e.outcome), [{ kind: "stopped" }]);
    });

    it("keeps what a stopped turn had written in the session, for the next message to build on", async () => {
      const first = new Run(make());
      first.session.send({ turn: "t1", content: "stream:200", choice: null });
      await first.until("words", () => first.writing("t1").startsWith("1 2 3 "));
      first.session.interrupt();
      await first.until("exit", () => first.events.some((e) => e.t === "exited"));
      assert.deepEqual(first.finished("t1").map((e) => e.outcome), [{ kind: "stopped" }]);
      const resumed = new Run(make(), true, first.native());
      resumed.session.send({ turn: "t2", content: "last words?", choice: null });
      await resumed.until("reply", () => resumed.finished("t2").length === 1);
      assert.ok(resumed.finished("t2")[0]!.reply.startsWith(`echo: ${first.writing("t1").trim()} `), resumed.finished("t2")[0]!.reply);
      await resumed.session.close("now");
    });

    it("gives a command the owner stopped no output of its own", async () => {
      const run = new Run(make());
      run.session.send({ turn: "t1", content: "steps:20", choice: null });
      await run.until("the second command", () => run.steps().some((s) => s.kind === "tool" && s.id === "s2"));
      run.session.interrupt();
      await run.until("exit", () => run.events.some((e) => e.t === "exited"));
      assert.deepEqual(run.finished("t1").map((e) => e.outcome), [{ kind: "stopped" }]);
      assert.deepEqual(run.steps().filter((s) => s.kind === "result"), [{ kind: "result", id: "s1", text: "ok", failed: false }]);
    });

    it("stops a turn whose harness does not answer the stop", async () => {
      const run = new Run(make());
      run.session.send({ turn: "t1", content: "deaf", choice: null });
      await run.until("started", () => run.events.some((e) => e.t === "started"));
      run.session.interrupt();
      await run.until("exit", () => run.events.some((e) => e.t === "exited"));
      assert.deepEqual(run.finished("t1").map((e) => e.outcome), [{ kind: "stopped" }]);
    });

    it("finishes a turn in flight interrupted when the session is closed now", async () => {
      const run = new Run(make());
      run.session.send({ turn: "t1", content: "slow:5000", choice: null });
      await run.until("started", () => run.events.some((e) => e.t === "started"));
      await run.session.close("now");
      assert.deepEqual(run.finished("t1").map((e) => e.outcome), [{ kind: "interrupted" }]);
    });

    it("stays working while background work outlives its turn, and stops once it ends", async () => {
      const run = new Run(make());
      run.session.send({ turn: "t1", content: "bg:400", choice: null });
      await run.until("t1", () => run.finished("t1").length === 1);
      assert.deepEqual(run.session.background(60_000), { working: true, holds: true });
      await run.until("the work's end", () => !run.session.background(60_000).working);
      assert.deepEqual(run.session.background(60_000), { working: false, holds: false });
      if (the.ownTurns) {
        await run.until("its own turn", () => run.events.some((e) => e.t === "finished" && e.turn.startsWith("own:")));
        const own = run.events.find((e) => e.t === "own")!;
        assert.deepEqual(run.finished((own as { turn: string }).turn).map((e) => [e.outcome, e.reply]), [[{ kind: "done" }, "the job ended"]]);
      }
      await run.session.close("wait");
    });

    it("resumes a session it ran before, and refuses one another process holds: its turn finishes in-terminal", async () => {
      const first = new Run(make());
      first.session.send({ turn: "t1", content: "hello", choice: null });
      await first.until("t1", () => first.finished("t1").length === 1);
      await first.session.close("wait");
      const native = first.native();
      assert.equal(native !== null, the.names);

      const resumed = new Run(make(), true, native);
      resumed.session.send({ turn: "t2", content: "again", choice: null });
      await resumed.until("t2", () => resumed.finished("t2").length === 1);
      await resumed.session.close("wait");
      assert.deepEqual(resumed.finished("t2").map((e) => e.outcome), [{ kind: "done" }]);
      assert.equal(resumed.native(), null);

      writeFileSync(join(root, "state", `${native ?? SESSION}.lock`), "");
      const held = new Run(make(), true, native);
      held.session.send({ turn: "t3", content: "hello", choice: null });
      await held.until("exit", () => held.events.some((e) => e.t === "exited"));
      assert.deepEqual(held.finished("t3").map((e) => e.outcome), [{ kind: "in-terminal" }]);
    });

    it("finishes a turn the usage limit refused as limited", async () => {
      const run = new Run(make());
      run.session.send({ turn: "t1", content: "limit", choice: null });
      await run.until("t1", () => run.finished("t1").length === 1);
      await run.session.close("wait");
      assert.equal(run.finished("t1")[0]!.outcome.kind, "limited");
    });

    it("emits nothing that carries the machine's credentials", async () => {
      const run = new Run(make());
      run.session.send({ turn: "t1", content: "tool", choice: null });
      await run.until("t1", () => run.finished("t1").length === 1);
      await run.session.close("wait");
      const said = JSON.stringify(run.events);
      assert.equal(said.includes(SECRET), false);
      assert.equal(said.includes("bot-token-1"), false);
      assert.deepEqual(
        run.events.filter((e) => e.t === "progress").flatMap((e) => (e as { steps: unknown[] }).steps),
        the.toolSteps,
      );
    });

    it("reads a message offered to a working turn inside that turn, and says so once", async () => {
      const run = new Run(make());
      run.session.send({ turn: "t1", content: "steps:4", choice: null });
      await run.until("work", () => run.steps().some((s) => s.kind === "tool"));
      run.session.steer!({ turn: "t2", content: "in English", choice: null });
      run.session.steer!({ turn: "t2", content: "in English", choice: null });
      await run.until("t1", () => run.finished("t1").length === 1);
      assert.match(run.finished("t1")[0]!.reply, /^echo: in English \(turn 1 /);
      assert.deepEqual(run.events.filter((e) => e.t === "steered" || e.t === "taken").map((e) => ({ ...e, at: 0 })), [{ t: "steered", turn: "t2", target: "t1", at: 0 }]);
      assert.equal(run.session.background(60_000).working, false);
      await run.session.close("wait");
    });

    it("reads all it was offered during a step together, and says so no sooner than it does", async () => {
      const run = new Run(make());
      await run.working("long:500", { t2: "in English", t3: "and shorter" });
      await new Promise((r) => setTimeout(r, 250));
      assert.deepEqual(run.read(), []);
      await run.until("t1", () => run.finished("t1").length === 1);
      assert.match(run.finished("t1")[0]!.reply, /^echo: in English and shorter \(turn 1 /);
      assert.deepEqual(run.read(), [["t2", "in", "t1"], ["t3", "in", "t1"]]);
      await run.session.close("wait");
    });

    it("reads what it was offered at once when asked to, and the running command goes on", async () => {
      const run = new Run(make());
      await run.working("long:4000", { t2: "in English", t3: "and shorter" });
      assert.equal(run.session.steerNow!(["t2", "t3"]), true);
      const answering = the.movesCommands ? "t1" : "t2";
      await run.until("the answer", () => run.finished(answering).length === 1, 3000);
      assert.match(run.finished(answering)[0]!.reply, the.movesCommands ? /^echo: in English and shorter \(/ : /^echo: in English and shorter and goes on \(/);
      assert.deepEqual(run.read(), the.movesCommands ? [["t2", "in", "t1"], ["t3", "in", "t1"]] : [["t2", "next"], ["t3", "in", "t2"]]);
      assert.deepEqual(run.finished("t1").map((e) => e.outcome), [{ kind: the.movesCommands ? "done" : "stopped" }]);
      assert.equal(run.session.background(60_000).working, true);
      await run.until("the command's end", () => !run.session.background(60_000).working);
      assert.equal(run.events.some((e) => e.t === "exited"), false);
      await run.session.close("wait");
    });

    for (const [what, content] of [["a model that says nothing", "slow:20000"], ["a tool that nothing can run beside", "both:20000"]] as const) {
      it(`cuts a turn held by ${what} for a message to read now, which is the next turn`, async () => {
        const run = new Run(make());
        await run.working(content, { t2: "in English", t3: "and shorter" });
        run.session.steerNow!(["t2", "t3"]);
        await run.until("t2", () => run.finished("t2").length === 1);
        assert.deepEqual(run.finished("t1").map((e) => e.outcome), [{ kind: "stopped" }]);
        assert.match(run.finished("t2")[0]!.reply, /^echo: in English and shorter and goes on \(/);
        assert.deepEqual(run.read(), [["t2", "next"], ["t3", "in", "t2"]]);
        assert.deepEqual(run.steps().filter((s) => s.kind === "result" && s.failed), []);
        await run.session.close("now");
      });
    }

    it("keeps what a turn had written when it is cut for a message, which can build on it", async () => {
      const run = new Run(make());
      await run.working("stream:200", { t2: "last words?" });
      run.session.steerNow!(["t2"]);
      await run.until("t2", () => run.finished("t2").length === 1);
      assert.deepEqual(run.finished("t1").map((e) => e.outcome), [{ kind: "stopped" }]);
      assert.ok(run.finished("t2")[0]!.reply.startsWith(`echo: ${run.writing("t1").trim()} `), run.finished("t2")[0]!.reply);
      await run.session.close("wait");
    });

    it("says that it was offered nothing to read now, and its turn goes on", async () => {
      const run = new Run(make());
      await run.working("steps:2", {});
      assert.equal(run.session.steerNow!(["t2"]), false);
      await run.until("t1", () => run.finished("t1").length === 1);
      assert.deepEqual(run.finished("t1").map((e) => e.outcome), [{ kind: "done" }]);
      await run.session.close("wait");
    });

    for (const now of [false, true]) {
      it(`runs nothing it was offered after a Stop${now ? ", not even what it was to read now" : ""}`, async () => {
        const run = new Run(make());
        await run.working("long:20000", { t2: "in English" });
        if (now) run.session.steerNow!(["t2"]);
        run.session.interrupt();
        await run.until("exit", () => run.events.some((e) => e.t === "exited"));
        assert.deepEqual(run.finished("t1").map((e) => e.outcome), [{ kind: "stopped" }]);
        assert.deepEqual(run.read(), []);
        assert.equal(run.events.filter((e) => e.t === "finished").length, 1);
      });
    }

    if (the.ownTurns) it("reads a message in a turn it started itself", async () => {
      const run = new Run(make());
      run.session.send({ turn: "t1", content: "bgsteps:50:0", choice: null });
      await run.until("its own work", () => run.events.some((e) => e.t === "own") && run.steps().some((s) => s.kind === "tool" && s.id === "s1"));
      const own = (run.events.find((e) => e.t === "own") as { turn: string }).turn;
      run.session.steer!({ turn: "t2", content: "in English", choice: null });
      await run.until("its end", () => run.finished(own).length === 1);
      assert.equal(run.finished(own)[0]!.reply, "echo: in English");
      assert.deepEqual(run.read(), [["t2", "in", own]]);
      await run.session.close("wait");
    });

    it("answers a message offered too late exactly once, as the turn after", async () => {
      const run = new Run(make());
      run.session.send({ turn: "t1", content: "steps:2", choice: null });
      await run.until("work", () => run.steps().some((s) => s.kind === "tool"));
      run.session.steer!({ turn: "t2", content: the.late === "taken" ? "/compact" : "reject", choice: null });
      await run.until("t1", () => run.finished("t1").length === 1);
      if (the.late === "left") {
        assert.deepEqual(run.events.filter((e) => e.t === "steered" || e.t === "taken"), []);
        run.session.send({ turn: "t2", content: "reject", choice: null });
      }
      await run.until("t2", () => run.finished("t2").length === 1);
      await run.session.close("wait");
      assert.match(run.finished("t1")[0]!.reply, /^echo: steps:2 \(turn 1 /);
      assert.match(run.finished("t2")[0]!.reply, /^echo: (\/compact|reject) \(turn 2 /);
      assert.deepEqual(run.events.filter((e) => e.t === "own" || e.t === "finished").map((e) => (e as { turn: string }).turn), ["t1", "t2"]);
    });

    if (the.movesCommands) it("waits until a command that just began can go on in the background, rather than cut the turn", async () => {
      const run = new Run(make());
      await run.working("young:1500", { t2: "in English" });
      run.session.steerNow!(["t2"]);
      await run.until("t1", () => run.finished("t1").length === 1);
      assert.match(run.finished("t1")[0]!.reply, /^echo: in English \(turn 1 /);
      assert.deepEqual(run.read(), [["t2", "in", "t1"]]);
      assert.equal(run.session.background(60_000).working, true);
      await run.session.close("now");
    });

    if (the.movesCommands) it("asks again for a model that could not be tried", async () => {
      const run = new Run(make());
      const choice = { model: "flaky", effort: null };
      const replies = [];
      for (const turn of ["t1", "t2"]) {
        run.session.send({ turn, content: "model?", choice });
        await run.until(turn, () => run.finished(turn).length === 1);
        replies.push(/^echo: (\S+)/.exec(run.finished(turn)[0]!.reply)?.[1]);
      }
      assert.deepEqual(replies, ["default/auto", "flaky/auto"]);
      await run.session.close("wait");
    });

    for (const how of ["with the message", "before it"]) {
      it(`reads a message in the same turn when a model and effort were picked ${how}, and goes on with them`, async () => {
        const run = new Run(make());
        await run.working("steps:4", {});
        const choice = { model: the.another, effort: "high" };
        if (how === "before it") run.session.choose!(choice);
        run.session.steer!({ turn: "t2", content: "model?", choice });
        await run.until("t1", () => run.finished("t1").length === 1);
        assert.match(run.finished("t1")[0]!.reply, new RegExp(the.switchesInTurn ? `${the.another}.*high` : "model default effort default"));
        assert.deepEqual(run.read(), [["t2", "in", "t1"]]);
        run.session.send({ turn: "t3", content: "model?", choice: null });
        await run.until("t3", () => run.finished("t3").length === 1);
        assert.match(run.finished("t3")[0]!.reply, new RegExp(`${the.another}.*high`));
        await run.session.close("wait");
      });
    }

    it("shows the work of an agent it started, never its words, and stays working until that agent is done", async () => {
      const run = new Run(make());
      run.session.send({ turn: "t1", content: "team", choice: null });
      await run.until("t1", () => run.finished("t1").length === 1);
      const words = (text: string) => run.events.some((e) => (e.t === "delta" && e.text.includes(text)) || (e.t === "finished" && e.reply.includes(text)) || (e.t === "progress" && e.steps.some((s) => s.kind === "text" && s.text.includes(text))));
      await run.until("the agent's end", () => !run.session.background(60_000).working);
      assert.equal(words("subagent words"), false);
      assert.deepEqual(run.steps().filter((s) => s.kind === "tool").map((s) => [s.name, s.summary]), [["Agent", "check it"], ["Bash", "npm test"]]);
      assert.deepEqual(run.events.filter((e) => e.t === "own"), []);
      await run.session.close("wait");
    });

    it("shows work of a kind it does not know", async () => {
      const run = new Run(make());
      run.session.send({ turn: "t1", content: "new work", choice: null });
      await run.until("t1", () => run.finished("t1").length === 1);
      await run.session.close("wait");
      assert.deepEqual(run.steps().filter((s) => s.kind !== "text").map((s) => (s.kind === "tool" ? s.name : s.kind === "result" && s.failed)), [the.newWork, false]);
    });

    it("shows that it compacted the conversation, and says something back", async () => {
      const run = new Run(make());
      run.session.send({ turn: "t1", content: "compact now", choice: null });
      await run.until("t1", () => run.finished("t1").length === 1);
      await run.session.close("wait");
      assert.deepEqual(run.steps().filter((s) => s.kind !== "text").map((s) => (s.kind === "tool" ? s.name : s.kind === "result" && s.failed)), ["context compaction", false]);
      assert.deepEqual(run.events.flatMap((e) => (e.t === "started" || e.t === "progress" || e.t === "finished" ? [e.t] : [])).filter((t, i, all) => t !== all[i - 1]), ["started", "progress", "finished"]);
      assert.deepEqual(run.finished("t1")[0]!.outcome, { kind: "done" });
      assert.notEqual(run.finished("t1")[0]!.reply, "");
    });

    it("says its models once per machine", async () => {
      const harness = make();
      const first = new Run(harness);
      first.session.send({ turn: "t1", content: "hello", choice: null });
      await first.until("t1", () => first.finished("t1").length === 1 && first.events.some((e) => e.t === "catalog"));
      await first.session.close("wait");
      const second = new Run(harness, true, first.native());
      second.session.send({ turn: "t2", content: "hello", choice: null });
      await second.until("t2", () => second.finished("t2").length === 1);
      await second.session.close("wait");
      assert.deepEqual(first.events.filter((e) => e.t === "catalog").map((e) => (e as { catalog: { models: { value: string }[] } }).catalog.models.map((m) => m.value)), [the.models]);
      assert.deepEqual(second.events.filter((e) => e.t === "catalog"), []);
    });
  });
}

/** The argv of the owner's TUI on the conversation, run on `choice`. */
function tui(harness: Harness, model: string | null, effort: string | null): string[] {
  return harness.terminal({ session: { id: SESSION, fresh: false }, native: SESSION, choice: { model, effort }, owner: null, machine: null }).argv;
}

describe("the claude harness", () => {
  it("opens the owner's TUI on the model and effort the conversation runs on in the chat", () => {
    const harness = HARNESSES[0]![1].make();
    assert.deepEqual(tui(harness, "sonnet", "high").slice(-4), ["--model", "sonnet", "--effort", "high"]);
    assert.deepEqual(tui(harness, null, null).filter((a) => a === "--model" || a === "--effort"), []);
  });

  it("says the commands and skills of the session", async () => {
    const run = new Run(HARNESSES[0]![1].make());
    run.session.send({ turn: "t1", content: "hello", choice: null });
    await run.until("t1", () => run.finished("t1").length === 1);
    await run.session.close("wait");
    assert.deepEqual(run.events.find((e) => e.t === "offers"), { t: "offers", commands: ["compact", "seo-data"], skills: ["seo-data"] });
  });
});

describe("the codex harness", () => {
  it("answers the first turn while a slow model list is still pending", async () => {
    const run = new Run(new CodexHarness(config(), undefined, undefined, { ...env(), FAKE_CODEX_CATALOG_MS: "250" }));
    run.session.send({ turn: "t1", content: "hello", choice: null });
    await run.until("reply and model list", () => run.finished("t1").length === 1 && run.events.some((e) => e.t === "catalog"));
    await run.session.close("wait");
    assert.deepEqual(run.events.filter((e) => e.t === "finished" || e.t === "catalog").map((e) => e.t), ["finished", "catalog"]);
    assert.equal(run.finished("t1")[0]!.outcome.kind, "done");
  });

  it("opens the owner's TUI on the model and effort the conversation runs on in the chat", () => {
    const harness = HARNESSES[1]![1].make();
    const argv = tui(harness, "gpt-6.2-astra", "low");
    assert.ok(argv.join(" ").includes('-c model="gpt-6.2-astra" -c model_reasoning_effort="low"'));
    assert.equal(argv.at(-1), SESSION);
    assert.equal(tui(harness, null, null).some((a) => a.startsWith("model")), false);
  });

  it("signs the owner's TUI in with the gateway's ChatGPT placeholder, and signs it out on any other sign-in", () => {
    const harness = new CodexHarness({ ...config(), modelAuth: { kind: "gateway" } }, undefined, () => Date.UTC(2026, 11, 19), env());
    const open = (codex: NonNullable<MachineAuth["codex"]>) =>
      harness.terminal({ session: { id: SESSION, fresh: false }, native: SESSION, choice: { model: null, effort: null }, owner: null, machine: { claude: null, codex, git: {} } });
    const file = join(root, ".codex", "auth.json");
    open({ env: {}, config: {}, chatgpt: { accessToken: "placeholder.jwt.bucky", accountId: "acct-1", planType: "plus" } });
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), {
      auth_mode: "chatgpt",
      OPENAI_API_KEY: null,
      tokens: { id_token: "placeholder.jwt.bucky", access_token: "placeholder.jwt.bucky", refresh_token: "", account_id: "acct-1" },
      last_refresh: "2026-12-19T00:00:00.000Z",
    });
    assert.equal(statSync(file).mode & 0o777, 0o600);
    open({ env: { BUCKY_OPENAI_KEY: "placeholder" }, config: {}, chatgpt: null });
    assert.equal(existsSync(file), false);
  });

  it("names the databases Codex goes through, wherever its home is", async () => {
    const harness = new CodexHarness(config(), undefined, undefined, env());
    assert.deepEqual(await harness.reads(), []);
    mkdirSync(join(root, ".codex"), { recursive: true });
    for (const name of ["state_5.sqlite", "state_5.sqlite-wal", "state_5.sqlite-shm", "config.toml"]) writeFileSync(join(root, ".codex", name), "");
    assert.deepEqual((await harness.reads()).sort(), ["state_5.sqlite", "state_5.sqlite-wal"].map((name) => join(root, ".codex", name)));
  });

  it("leaves the TUI's own sign-in alone off the gateway", () => {
    mkdirSync(join(root, ".codex"), { recursive: true });
    writeFileSync(join(root, ".codex", "auth.json"), "mine");
    tui(HARNESSES[1]![1].make(), null, null);
    assert.equal(readFileSync(join(root, ".codex", "auth.json"), "utf8"), "mine");
  });

  it("runs each turn on the model and effort the owner chose", async () => {
    const run = new Run(HARNESSES[1]![1].make());
    run.session.send({ turn: "t1", content: "model?", choice: { model: "gpt-6.2-astra", effort: "low" } });
    await run.until("t1", () => run.finished("t1").length === 1);
    run.session.send({ turn: "t2", content: "model?", choice: null });
    await run.until("t2", () => run.finished("t2").length === 1);
    await run.session.close("wait");
    assert.deepEqual([run.finished("t1")[0]!.reply, run.finished("t2")[0]!.reply], ["model gpt-6.2-astra effort low", "model gpt-6.2-astra effort low"]);
  });

  it("ends a turn at once when the provider's edge answers with an HTML 403, instead of waiting out Codex's retries", async () => {
    const run = new Run(HARNESSES[1]![1].make());
    const sent = Date.now();
    run.session.send({ turn: "t1", content: "blocked", choice: null });
    await run.until("t1", () => run.finished("t1").length === 1);
    await run.session.close("now");
    assert.deepEqual(run.finished("t1").map((e) => e.outcome), [{ kind: "error", message: UPSTREAM_BLOCKED }]);
    assert.ok(Date.now() - sent < 3000);
  });

  it("ends a refused workspace lookup without waiting through Codex retries", async () => {
    const machine = {
      claude: null,
      codex: { env: {}, config: {}, chatgpt: { accessToken: "placeholder.jwt.bucky", accountId: "acct-7", planType: "plus" } },
      git: {},
    };
    const harness = new CodexHarness({ ...config(), modelAuth: { kind: "gateway" } }, undefined, undefined, env());
    const run = new Run(harness, false, null, machine);
    run.session.send({ turn: "t1", content: "workspace-401", choice: null });
    await run.until("t1", () => run.finished("t1").length === 1);
    await run.session.close("now");
    assert.deepEqual(run.finished("t1").map((e) => e.outcome), [{ kind: "error", message: CODEX_SIGN_IN }]);
  });

  it("signs in with the gateway's ChatGPT placeholder login, both for a conversation and for the catalog", async () => {
    const machine = {
      claude: null,
      codex: { env: {}, config: { chatgpt_base_url: '"https://gw.example/model/chatgpt/backend-api/"' }, chatgpt: { accessToken: "placeholder.jwt.bucky", accountId: "acct-7", planType: "plus" } },
      git: {},
    };
    const harness = new CodexHarness({ ...config(), modelAuth: { kind: "gateway" } }, undefined, undefined, env());
    assert.deepEqual((await harness.catalog(machine))?.models.map((m) => m.value), ["gpt-6.3-astra", "gpt-6.2-astra"]);
    const events: HarnessEvent[] = [];
    const session = harness.open({ session: { id: SESSION, fresh: true }, resume: false, native: null, choice: { model: null, effort: null }, owner: null, machine }, (e) => events.push(e));
    session.send({ turn: "t1", content: "hello", choice: null });
    for (const end = Date.now() + 5000; Date.now() < end && !events.some((e) => e.t === "finished"); ) await new Promise((r) => setTimeout(r, 10));
    await session.close("wait");
    assert.deepEqual(events.filter((e) => e.t === "finished").map((e) => (e as { outcome: unknown }).outcome), [{ kind: "done" }]);
    const logins = readFileSync(join(root, "codex.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { login?: unknown }).filter((l) => l.login).map((l) => l.login);
    assert.deepEqual(logins, [
      { type: "chatgptAuthTokens", accessToken: "placeholder.jwt.bucky", chatgptAccountId: "acct-7", chatgptPlanType: "plus" },
      { type: "chatgptAuthTokens", accessToken: "placeholder.jwt.bucky", chatgptAccountId: "acct-7", chatgptPlanType: "plus" },
    ]);
  });

  it("lists Codex's default model first and leaves hidden ones out, so a pick of none reads as the default", () => {
    const listed = (id: string, extra: Record<string, unknown> = {}) => ({ id, displayName: id.toUpperCase(), description: `${id} model`, hidden: false, isDefault: false, supportedReasoningEfforts: [{ reasoningEffort: "low" }], ...extra });
    assert.deepEqual(catalogOf([listed("gpt-a"), listed("gpt-b", { isDefault: true }), listed("gpt-c", { hidden: true })]), {
      models: [
        { value: "gpt-b", name: "GPT-B", description: "gpt-b model", efforts: ["low"] },
        { value: "gpt-a", name: "GPT-A", description: "gpt-a model", efforts: ["low"] },
      ],
      defaultModel: "gpt-b",
    });
  });

  it("reports the turn's token usage from Codex's own count", async () => {
    const run = new Run(HARNESSES[1]![1].make());
    run.session.send({ turn: "t1", content: "hello", choice: null });
    await run.until("t1", () => run.finished("t1").length === 1);
    await run.session.close("wait");
    assert.deepEqual(run.finished("t1")[0]!.usage, { apiEquivalentUsd: 0, inputTokens: 100, outputTokens: 20, cacheReadTokens: 10, cacheCreationTokens: 0, durationMs: 42 });
  });
});
