// An ability on the bot's machine: its skit targets selected and its setup run, both undone when it goes, and a
// target someone else selected left alone.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { AbilityInstall } from "../../chat/src/abilities.ts";
import { type AbilityRecord, NO_ABILITIES, applyAbilities } from "../src/abilities.ts";

const CODING: AbilityInstall = { id: "coding", version: "1", skills: ["eng"], setup: [{ id: "previews", install: ["make", "install"], remove: ["make", "remove"] }] };

function machine(fail: Record<string, { code: number; output: string }> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "box-abilities-"));
  const state = join(dir, "state.json");
  const calls: string[][] = [];
  const saved: AbilityRecord[] = [];
  const host = {
    skit: ["skit"],
    skitState: state,
    checkout: "/repo",
    run: async (argv: string[], cwd: string) => {
      assert.equal(cwd, "/repo");
      calls.push(argv);
      return fail[argv.join(" ")] ?? { code: 0, output: "" };
    },
  };
  const skit = (selections: string[], source = true, instructions = false) =>
    writeFileSync(state, JSON.stringify({ source: source ? { kind: "git" } : null, selections, instructions_on: instructions }));
  return { host, calls, saved, save: (r: AbilityRecord) => saved.push(r), skit };
}

describe("applyAbilities", () => {
  test("selects an ability's targets from the checkout when skit has no source, runs its setup, and undoes both when it goes", async () => {
    const m = machine();
    const installed = await applyAbilities(m.host, NO_ABILITIES, [CODING], m.save);
    assert.deepEqual(m.calls, [["skit", "install", "eng", "--no-instructions", "--source", "/repo"], ["make", "install"]]);
    assert.deepEqual(installed, { abilities: [{ id: "coding", version: "1", remove: [["make", "remove"]] }], targets: ["eng"], skit: true });

    m.skit(["eng"]);
    m.calls.length = 0;
    assert.deepEqual(await applyAbilities(m.host, installed, [CODING], m.save), installed);
    assert.deepEqual(m.calls, []);

    assert.deepEqual(await applyAbilities(m.host, installed, [], m.save), NO_ABILITIES);
    assert.deepEqual(m.calls, [["make", "remove"], ["skit", "uninstall"]]);
  });

  test("leaves skit on the machine once anything else is selected in it, even when the box brought it", async () => {
    const m = machine();
    m.skit(["eng", "seo"]);
    assert.deepEqual(await applyAbilities(m.host, { abilities: [], targets: ["eng"], skit: true }, [], m.save), { abilities: [], targets: [], skit: true });
    assert.deepEqual(m.calls, [["skit", "remove", "eng"]]);
  });

  test("leaves a target the owner or the template selected, and never passes a source over skit's own", async () => {
    const m = machine();
    m.skit(["all", "eng"]);
    const installed = await applyAbilities(m.host, NO_ABILITIES, [{ ...CODING, skills: ["eng", "seo"] }], m.save);
    assert.deepEqual(m.calls, [["skit", "install", "seo", "--no-instructions"], ["make", "install"]]);
    assert.deepEqual([installed.targets, installed.skit], [["seo"], false]);

    m.skit(["all", "eng", "seo"]);
    m.calls.length = 0;
    await applyAbilities(m.host, installed, [], m.save);
    assert.deepEqual(m.calls, [["make", "remove"], ["skit", "remove", "seo"]]);
  });

  test("turns off the library's global instructions once on a machine whose skit still places them, and removes no target", async () => {
    const m = machine();
    m.skit(["all", "eng"], true, true);
    const installed = await applyAbilities(m.host, NO_ABILITIES, [CODING], m.save);
    assert.deepEqual(m.calls, [["skit", "install", "--no-instructions"], ["make", "install"]]);
    assert.deepEqual([installed.targets, installed.skit], [[], false]);

    m.skit(["all", "eng"]);
    m.calls.length = 0;
    await applyAbilities(m.host, installed, [CODING], m.save);
    assert.deepEqual(m.calls, []);
  });

  test("runs a new version's setup again without its removal", async () => {
    const m = machine();
    m.skit(["eng"]);
    const installed = { abilities: [{ id: "coding", version: "1", remove: [["make", "remove"]] }], targets: ["eng"], skit: true };
    const next = await applyAbilities(m.host, installed, [{ ...CODING, version: "2", setup: [{ id: "previews", install: ["make", "install2"], remove: ["make", "remove2"] }] }], m.save);
    assert.deepEqual(m.calls, [["make", "install2"]]);
    assert.deepEqual(next.abilities, [{ id: "coding", version: "2", remove: [["make", "remove2"]] }]);
  });

  test("a failed step throws with its output and keeps the targets it selected, so the next sync finishes it", async () => {
    const m = machine({ "make install": { code: 2, output: "no make\n" } });
    await assert.rejects(applyAbilities(m.host, NO_ABILITIES, [CODING], m.save), { message: "make install exited with 2: no make" });
    assert.deepEqual(m.saved.at(-1), { abilities: [], targets: ["eng"], skit: true });
  });
});
