// An ability's setup on the machine: targets found as they are now, each step judged from its check, steps run in
// order when asked (one target, or all), a step only the bot can do asked of the Desk once, and nothing remembered
// that a check does not prove.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { AbilityInstall, BoxStep } from "../../chat/src/abilities.ts";
import { Setup, setupSummary } from "../src/setup.ts";

const cmd = (...run: string[]) => ({ run, params: run.filter((w) => /^\{.*\}$/.test(w)).map((w) => w.slice(1, -1)), timeoutS: 30 });
const step = (s: Partial<BoxStep> & Pick<BoxStep, "id" | "kind">): BoxStep => ({ per: null, optional: false, auto: false, active: true, command: null, undo: null, check: null, prompt: null, skill: null, ...s });

const CODING: AbilityInstall = {
  id: "coding",
  version: "3.0.0",
  package: "abilities/coding",
  skills: [],
  machine: [{ id: "gh", run: ["gh-install"], undo: ["gh-remove"] }],
  steps: [
    { id: "github", kind: "connect" },
    step({ id: "gh", kind: "command", auto: true, command: cmd("gh-install") }),
    step({ id: "hooks", kind: "command", command: cmd("hooks", "install") }),
    step({ id: "gate", kind: "agent", per: "repo", skill: "land-setup", check: cmd("ready", "gate", "{repo}") }),
    step({ id: "previews", kind: "agent", per: "repo", optional: true, prompt: "Set up previews.", check: cmd("ready", "previews", "{repo}") }),
  ],
  targets: { repo: cmd("find-repos") },
};

function machine(answers: Record<string, { code: number; output: string }>, reachable = true) {
  const dir = mkdtempSync(join(tmpdir(), "box-setup-"));
  const calls: string[] = [];
  const turns: { step: string; target: string | null; title: string; text: string }[] = [];
  let now = 1_000_000;
  const setup = new Setup({
    run: async (argv, cwd) => {
      assert.equal(cwd, join("/repo", "abilities/coding"));
      calls.push(argv.join(" "));
      return answers[argv.join(" ")] ?? { code: 1, output: "not set up\n" };
    },
    checkout: "/repo",
    state: join(dir, "setup.json"),
    turn: (_ability, step, target, title, text) => (turns.push({ step, target, title, text }), reachable),
    manual: "/home/sprite/.agents/manual",
    now: () => now,
  });
  return { setup, calls, turns, later: (ms: number) => (now += ms) };
}

const REPOS = { "find-repos": { code: 0, output: JSON.stringify([{ id: "/home/sprite/site", label: "cychien/site" }, { id: "/home/sprite/api", label: "cychien/api" }]) } };
const rows = (report: { rows: { step: string; target: string | null; state: string }[] }) => report.rows.map((r) => `${r.step}${r.target ? `@${r.target.split("/").at(-1)}` : ""}=${r.state}`);
const LOOK = { run: false, target: null };

describe("Setup.report", () => {
  test("starts a packaged setup skill beside its private guides", async () => {
    const m = machine({ ...REPOS, "hooks install": { code: 0, output: "" } });
    await m.setup.report({ ...CODING, skills: [{ use: "./skills/land-setup", invoke: "manual" }] }, { run: true, target: "/home/sprite/site" }, ["gh"]);
    assert.equal(m.turns[0]?.text, "Follow the skill in /repo/abilities/coding/skills/land-setup/SKILL.md for this: /home/sprite/site");
  });

  test("finds the targets and judges each step from what is on the machine: one already done counts, and the rest wait on the steps before them", async () => {
    const m = machine({ ...REPOS, "ready gate /home/sprite/site": { code: 0, output: "" } });
    const report = await m.setup.report(CODING, LOOK, ["gh"]);
    assert.deepEqual(report.targets, { repo: [{ id: "/home/sprite/site", label: "cychien/site" }, { id: "/home/sprite/api", label: "cychien/api" }] });
    assert.deepEqual(rows(report), ["gh=done", "hooks=todo", "gate@site=done", "previews@site=waiting", "gate@api=waiting", "previews@api=waiting"]);
    assert.equal(report.at, 1_000_000);
  });

  test("runs every step that can run, in order, and asks the Desk for the ones only the bot can do, once", async () => {
    const m = machine({ ...REPOS, "hooks install": { code: 0, output: "" } });
    const first = await m.setup.report(CODING, { run: true, target: null }, ["gh"]);
    assert.deepEqual(rows(first), ["gh=done", "hooks=done", "gate@site=running", "previews@site=waiting", "gate@api=running", "previews@api=waiting"]);
    assert.deepEqual(m.turns, [
      { step: "gate", target: "/home/sprite/site", title: "Set up site", text: "Follow the skill in /home/sprite/.agents/manual/land-setup/SKILL.md for this: /home/sprite/site" },
      { step: "gate", target: "/home/sprite/api", title: "Set up api", text: "Follow the skill in /home/sprite/.agents/manual/land-setup/SKILL.md for this: /home/sprite/api" },
    ]);

    m.calls.length = 0;
    const again = await m.setup.report(CODING, { run: true, target: null }, ["gh"]);
    assert.deepEqual(rows(again), rows(first));
    assert.equal(m.turns.length, 2);
    assert.equal(m.calls.includes("hooks install"), false, "a command step done is judged from what it did, not run again");

    m.later(3 * 3600_000);
    await m.setup.report(CODING, { run: true, target: null }, ["gh"]);
    assert.equal(m.turns.length, 4, "a step asked hours ago and still not done is asked again");
  });

  test("runs the named target's steps and the ones every target needs first, and counts a step done the moment its check passes", async () => {
    const answers = { ...REPOS, "hooks install": { code: 0, output: "" } } as Record<string, { code: number; output: string }>;
    const m = machine(answers);
    await m.setup.report(CODING, { run: true, target: "/home/sprite/api" }, ["gh"]);
    assert.deepEqual(m.turns.map((t) => t.target), ["/home/sprite/api"]);
    answers["ready gate /home/sprite/api"] = { code: 0, output: "" };
    const report = await m.setup.report(CODING, LOOK, ["gh"]);
    assert.deepEqual(rows(report).filter((r) => r.includes("api")), ["gate@api=done", "previews@api=todo"]);
  });

  test("records a failed command with the last line it printed, and runs it again when asked", async () => {
    const answers = { ...REPOS, "hooks install": { code: 2, output: "cloning\npermission denied\n" } } as Record<string, { code: number; output: string }>;
    const m = machine(answers);
    const failed = await m.setup.report(CODING, { run: true, target: null }, ["gh"]);
    assert.deepEqual(failed.rows[1], { step: "hooks", target: null, state: "failed", detail: "permission denied" });
    assert.equal(rows(await m.setup.report(CODING, LOOK, ["gh"]))[1], "hooks=failed");
    answers["hooks install"] = { code: 0, output: "" };
    assert.equal(rows(await m.setup.report(CODING, { run: true, target: null }, ["gh"]))[1], "hooks=done");
  });

  test("runs a step marked auto without being asked, and passes over one that does not apply", async () => {
    const m = machine({ ...REPOS, "hooks install": { code: 0, output: "" } });
    const install = { ...CODING, steps: CODING.steps.map((s) => (s.id === "hooks" ? { ...(s as BoxStep), auto: true } : s.id === "previews" ? { ...(s as BoxStep), active: false } : s)) };
    const report = await m.setup.report(install, LOOK, ["gh"]);
    assert.deepEqual(rows(report), ["gh=done", "hooks=done", "gate@site=todo", "previews@site=skipped", "gate@api=todo", "previews@api=skipped"]);
    assert.equal(m.turns.length, 0, "only the steps marked auto run unasked");
  });

  test("asks nothing it could not send, and says why", async () => {
    const m = machine({ ...REPOS, "hooks install": { code: 0, output: "" } }, false);
    const report = await m.setup.report(CODING, { run: true, target: "/home/sprite/site" }, ["gh"]);
    assert.deepEqual(report.rows[2], { step: "gate", target: "/home/sprite/site", state: "todo", detail: "Bucky could not be reached to start it; try again." });
    const again = await m.setup.report(CODING, LOOK, ["gh"]);
    assert.equal(again.rows[2]!.state, "todo");
  });

  test("finds nothing when the find command fails or prints anything but its list", async () => {
    const m = machine({ "find-repos": { code: 0, output: "oops" } });
    assert.deepEqual((await m.setup.report(CODING, LOOK, ["gh"])).targets, { repo: [] });
  });
});

describe("setupSummary", () => {
  test("tells the bot what was found and every step not done, with why", () => {
    assert.equal(
      setupSummary({
        at: 1,
        targets: { repo: [{ id: "/r/site", label: "cychien/site" }] },
        rows: [
          { step: "gh", target: null, state: "done", detail: null },
          { step: "gate", target: "/r/site", state: "failed", detail: "no CI" },
          { step: "previews", target: "/r/site", state: "skipped", detail: null },
        ],
      }),
      "repo: cychien/site\nNot done yet:\n- gate (/r/site): failed: no CI",
    );
  });
});
