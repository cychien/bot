import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { BoxConfig } from "../src/config.ts";
import { ClaudeHarness } from "../src/harness/claude.ts";
import type { Harness, HarnessEvent, HarnessSession } from "../src/harness/harness.ts";

const FAKE = new URL("./fake-claude.mjs", import.meta.url).pathname;
const SESSION = "33333333-3333-4333-8333-333333333333";
const SECRET = "oauth-secret-never-emitted";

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
    modelAuth: { kind: "subscription" },
    hold: { graceS: 120, processGraceS: 3600, doorbellPort: 0, stuckS: 1800 },
    spriteEnv: null,
    home: join(root, "box"),
    land: { command: ["true"], runnerJson: join(root, "runner.json") },
    skit: ["true"],
  };
}

function env(): NodeJS.ProcessEnv {
  return { PATH: process.env.PATH, HOME: root, FAKE_CLAUDE_STATE: join(root, "state"), FAKE_CLAUDE_LOG: join(root, "starts.jsonl"), CLAUDE_CODE_OAUTH_TOKEN: SECRET };
}

const HARNESSES: [string, () => Harness][] = [["claude", () => new ClaudeHarness(config(), undefined, undefined, env())]];

class Run {
  readonly events: HarnessEvent[] = [];
  readonly session: HarnessSession;
  constructor(harness: Harness, resume = false) {
    this.session = harness.open({ session: { id: SESSION, fresh: !resume }, resume, choice: { model: null, effort: null }, owner: null, machine: null }, (e) => this.events.push(e));
  }
  finished(turn: string) {
    return this.events.filter((e): e is Extract<HarnessEvent, { t: "finished" }> => e.t === "finished" && e.turn === turn);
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

afterEach(() => rmSync(root, { recursive: true, force: true }));

for (const [name, make] of HARNESSES) {
  describe(`the ${name} harness keeps the contract`, () => {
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
          ["finished", "t1", "echo: hello (turn 1 of this process, 1 in session)"],
          ["started", "t2", null],
          ["finished", "t2", "echo: again (turn 2 of this process, 2 in session)"],
          ["exited", null, null],
        ],
      );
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

    it("finishes a turn in flight interrupted when the session is closed now", async () => {
      const run = new Run(make());
      run.session.send({ turn: "t1", content: "slow:5000", choice: null });
      await run.until("started", () => run.events.some((e) => e.t === "started"));
      await run.session.close("now");
      assert.deepEqual(run.finished("t1").map((e) => e.outcome), [{ kind: "interrupted" }]);
    });

    it("stays working while background work outlives its turn, then finishes the turn it starts itself", async () => {
      const run = new Run(make());
      run.session.send({ turn: "t1", content: "bg:400", choice: null });
      await run.until("t1", () => run.finished("t1").length === 1);
      assert.deepEqual(run.session.background(60_000), { working: true, holds: true });
      await run.until("its own turn", () => run.events.some((e) => e.t === "finished" && e.turn.startsWith("own:")));
      assert.deepEqual(run.session.background(60_000), { working: false, holds: false });
      const own = run.events.find((e) => e.t === "own")!;
      assert.deepEqual(run.finished((own as { turn: string }).turn).map((e) => [e.outcome, e.reply]), [[{ kind: "done" }, "the job ended"]]);
      await run.session.close("wait");
    });

    it("refuses a session another process holds: its turn finishes in-terminal", async () => {
      writeFileSync(join(root, "state", `${SESSION}.lock`), "");
      const run = new Run(make());
      run.session.send({ turn: "t1", content: "hello", choice: null });
      await run.until("exit", () => run.events.some((e) => e.t === "exited"));
      assert.deepEqual(run.finished("t1").map((e) => e.outcome), [{ kind: "in-terminal" }]);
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
        [
          { kind: "tool", id: "t1", name: "Bash", summary: "git status", detail: "git status\ngit log" },
          { kind: "result", id: "t1", text: "clean", failed: false },
          { kind: "text", text: "echo: tool" },
        ],
      );
    });

    it("says once what it offers: its models, and the commands and skills of the session", async () => {
      const harness = make();
      const first = new Run(harness);
      first.session.send({ turn: "t1", content: "hello", choice: null });
      await first.until("t1", () => first.finished("t1").length === 1);
      await first.session.close("wait");
      const second = new Run(harness, true);
      second.session.send({ turn: "t2", content: "hello", choice: null });
      await second.until("t2", () => second.finished("t2").length === 1);
      await second.session.close("wait");
      assert.deepEqual(first.events.filter((e) => e.t === "catalog").map((e) => (e as { catalog: { models: { value: string }[] } }).catalog.models.map((m) => m.value)), [["default", "opus", "haiku"]]);
      assert.deepEqual(second.events.filter((e) => e.t === "catalog"), []);
      assert.deepEqual(first.events.find((e) => e.t === "offers"), { t: "offers", commands: ["compact", "seo-data"], skills: ["seo-data"] });
    });
  });
}
