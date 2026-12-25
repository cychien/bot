import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { type CloudAnswer, CloudChecks, type ProgramOwner } from "../src/cloudChecks";

const none = { state: "" };
const owner = (id: string, count: ProgramOwner["count"] = async () => null): ProgramOwner => ({ id, count });
const ran = async (answer: ReturnType<CloudChecks["run"]>) => (await answer) as CloudAnswer;
const cloud = (waits = {}) => new CloudChecks(env.READ_LOADER, { againMs: 0, runMs: 5_000, tryMs: 5_000, ...waits });
const run = (program: string, input: Parameters<CloudChecks["run"]>[3] = none, waits = {}) => ran(cloud(waits).run(owner("acc:bot"), { seats: program }, "seats", input));

describe("a check in the cloud", () => {
  it("reads the web and says what it found, with what it keeps for the next one", async () => {
    const program = `async ({ state, timezone }) => {
      const page = await (await fetch("https://web.test/seats")).text();
      return { found: page + " in " + timezone + " after " + state.seen, state: { seen: state.seen + 1 } };
    }`;
    expect(await run(program, { state: '{"seen":4}', timezone: "UTC" })).toEqual({
      output: "https://web.test/seats for Mozilla/5.0 (compatible; web-check/1.0) in UTC after 4",
      state: '{"seen":5}',
    });
  });

  it("finds nothing unless it says so, and keeps its state unless it names one", async () => {
    for (const result of ["undefined", "null", "{}", "{ found: null }", '{ found: "" }']) {
      expect(await run(`async () => (${result})`, { state: '"kept"' })).toEqual({ output: "", state: '"kept"' });
    }
    expect(await run("async ({ state }) => ({ state: state === null })")).toEqual({ output: "", state: "true" });
    expect(await run("() => ({ state: null });")).toEqual({ output: "", state: "null" });
  });

  it("is given the event that set it off", async () => {
    const event = JSON.stringify({ kind: "slack.message", text: "the form is broken" });
    expect(await run('({ event }) => ({ found: event.text.includes("broken") ? event.text : null })', { state: "", event })).toMatchObject({ output: "the form is broken" });
  });

  it("asks as itself only where the program names no one", async () => {
    const program = 'async () => ({ found: await (await fetch(new Request("https://web.test/", { headers: { "User-Agent": "me" } }))).text() })';
    expect(await run(program)).toMatchObject({ output: "https://web.test/ for me" });
  });

  it("says what went wrong, and where in the program", async () => {
    const failing = `async () => {
      const page = await fetch("https://web.test/503");
      if (!page.ok) throw new Error("The page answered " + page.status);
    }`;
    expect(await run(failing)).toEqual({ output: "The page answered 503 (line 3)", error: "It threw an error.", starts: true });
    for (const result of ['"4 seats"', "{ found: 4 }", '{ output: "4 seats" }', '["4 seats"]']) {
      expect(await run(`() => (${result})`)).toEqual({ output: "TypeError: Return { found, state }, with found as text or null.", error: "It threw an error.", starts: true });
    }
    expect(await run('() => ({ state: "x".repeat(16_000) })')).toMatchObject({ output: "RangeError: state may hold up to 16000 characters as JSON." });
    expect((await run('() => { throw new Error("x".repeat(9_000)); }')).output).toHaveLength(509);
    expect(await run("async () => { await scheduler.wait(60_000); }", none, { runMs: 50 })).toEqual({ output: "", error: "It was stopped after 0.05 seconds.", starts: true });
  });

  it.each([
    ["a shell script", "curl -s https://web.test/ | grep seats", /^SyntaxError: .+ \(line 1\)$/],
    ["a slip in the third line", "async () => {\n  const a = 1;\n  const b = ;\n}", /^SyntaxError: .+ \(line 3\)$/],
    ["a word that names nothing", "echo", /^ReferenceError: echo is not defined \(line 1\)$/],
    ["a value", "true", /^TypeError: It is no function\.$/],
  ])("does not start %s", async (_what, program, said) => {
    const answer = { output: expect.stringMatching(said), error: "It does not start.", starts: false };
    expect(await run(program)).toEqual(answer);
    expect(await cloud().try(owner("acc:bot"), "seats", program, null)).toEqual(answer);
  });

  it("tells a program that Cloudflare cannot read from one that it stopped", async () => {
    const answers = (error: Error) => {
      const loader = { get: () => ({ getEntrypoint: () => ({ run: () => Promise.reject(error) }) }) } as unknown as WorkerLoader;
      return new CloudChecks(loader).try(owner("acc:bot"), "seats", "() => null", none);
    };
    expect(await answers(new SyntaxError("Unexpected identifier 'https'"))).toEqual({ output: "SyntaxError: Unexpected identifier 'https'", error: "It does not start.", starts: false });
    expect(await answers(new Error("Worker exceeded CPU time limit."))).toEqual({ output: "Worker exceeded CPU time limit.", error: "It was stopped.", starts: true });
  });

  it("cuts a long finding", async () => {
    const { output } = await run('() => ({ found: "x".repeat(20_000) })');
    expect(output).toHaveLength(16_000);
    expect(output.endsWith("…")).toBe(true);
  });

  it("goes on beside others of its bot that are broken, and is not tried twice when it works", async () => {
    const good = '() => ({ found: "fine", state: (globalThis.runs = (globalThis.runs ?? 0) + 1) })';
    const programs = { seats: good, broken: "async () => {", empty: "() => null" };
    expect(await cloud().run(owner("acc:bot"), programs, "seats", none)).toEqual({ output: "fine", state: "1" });
    expect(await cloud().run(owner("acc:bot"), programs, "broken", none)).toMatchObject({ starts: false });
    expect(await cloud().run(owner("acc:other"), { seats: good }, "seats", none)).toEqual({ output: "fine", state: "1" });
  });

  it("is tried once more after a failure, by itself", async () => {
    const twice = '() => { globalThis.asked = (globalThis.asked ?? 0) + 1; if (Object.keys(globalThis).length && globalThis.asked < 2) throw new Error("busy"); return { found: "at last" }; }';
    expect(await cloud().run(owner("acc:retry"), { seats: twice }, "seats", none)).toMatchObject({ output: "at last" });
  });

  it("counts each run for the isolate it runs in, which a trial shares with the runs after it", async () => {
    const counted: string[] = [];
    const bot = owner("acc:counted", async (isolate) => (counted.push(isolate), { ok: true }));
    const [fine, broken] = ["() => null", "() => { throw new Error('no page'); }"];
    await cloud().try(bot, "seats", fine, none);
    await cloud().run(bot, { seats: fine }, "seats", none);
    await cloud().run(bot, { seats: fine, trains: broken }, "seats", none);
    await cloud().run(bot, { seats: fine, trains: broken }, "trains", none);
    const [alone, , both, , again] = counted;
    expect(counted).toEqual([alone, alone, both, both, again]);
    expect(new Set([alone, both, again]).size).toBe(3);
    for (const isolate of counted) expect(isolate).toMatch(/^acc:counted:[0-9a-f]{64}$/);
  });

  it("does not run without time left for it", async () => {
    const web = () => ({ found: "never" });
    const refused = { refused: { ok: false, reason: "plan_limit", message: "No time left this month.", resetsAt: 1 } } as const;
    const bot = owner("acc:refused", async () => refused.refused);
    const loader = { get: () => { throw new Error("It ran."); } } as unknown as WorkerLoader;
    expect(await new CloudChecks(loader).try(bot, "seats", String(web), none)).toEqual(refused);
    expect(await new CloudChecks(loader).run(bot, { seats: String(web) }, "seats", none)).toEqual(refused);
  });

  it("can be tried without being run, for one that waits for an event", async () => {
    expect(await cloud().try(owner("acc:bot"), "seats", "({ event }) => ({ found: event.text })", null)).toEqual({ output: "", state: "" });
  });

  it("reaches no cache that others of this Worker share", async () => {
    expect(await run("() => ({ found: typeof caches })")).toMatchObject({ output: "undefined" });
  });

  it("runs only a few at once", async () => {
    const checks = cloud();
    const programs = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`c${i}`, `async () => { await scheduler.wait(5); return { found: "${i}" }; }`]));
    const answers = await Promise.all(Object.keys(programs).map((id) => ran(checks.run(owner(`acc:${id}`), { [id]: programs[id]! }, id, none))));
    expect(answers.map((a) => a.output)).toEqual(Object.keys(programs).map((id) => id.slice(1)));
  });

  it("says so where it cannot run any", async () => {
    expect(await new CloudChecks(undefined, { againMs: 0, runMs: 1, tryMs: 1 }).run(owner("acc:bot"), { seats: "() => null" }, "seats", none)).toMatchObject({ error: "It cannot run in the cloud here." });
  });
});
