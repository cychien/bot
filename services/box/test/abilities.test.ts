// An ability on the bot's machine: its skills resolved against the library (a bundle expanded, a later entry
// overriding how one is invoked), the auto ones selected in skit and the manual ones kept apart, its machine steps run
// from its package, all undone when it goes, and a target someone else selected left alone.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { AbilityInstall } from "../../chat/src/abilities.ts";
import { type AbilityRecord, NO_ABILITIES, applyAbilities, library, resolveSkills } from "../src/abilities.ts";

function checkout() {
  const repo = mkdtempSync(join(tmpdir(), "box-library-"));
  const skill = (bundle: string, name: string, manual = false) => {
    mkdirSync(join(repo, "skills", bundle, name), { recursive: true });
    writeFileSync(join(repo, "skills", bundle, name, "SKILL.md"), `---\nname: ${name}\n${manual ? "disable-model-invocation: true\n" : ""}---\n`);
  };
  skill("eng", "feature");
  skill("eng", "verify");
  skill("eng", "architect", true);
  skill("shared", "land");
  mkdirSync(join(repo, "abilities", "coding"), { recursive: true });
  return repo;
}

const CODING: AbilityInstall = {
  id: "coding",
  version: "1",
  package: "abilities/coding",
  skills: [{ use: "eng" }, { use: "feature", invoke: "manual" }, { use: "land", invoke: "auto" }],
  machine: [{ id: "previews", run: ["make", "install"], undo: ["make", "remove"] }],
  steps: [],
  targets: {},
};

function machine(fail: Record<string, { code: number; output: string }> = {}) {
  const repo = checkout();
  const dir = mkdtempSync(join(tmpdir(), "box-abilities-"));
  const state = join(dir, "state.json");
  const calls: [string[], string][] = [];
  const saved: AbilityRecord[] = [];
  const host = {
    skit: ["skit"],
    skitState: state,
    checkout: repo,
    run: async (argv: string[], cwd: string) => {
      calls.push([argv, cwd]);
      return fail[argv.join(" ")] ?? { code: 0, output: "" };
    },
  };
  const skit = (selections: string[], source = true, instructions = false) =>
    writeFileSync(state, JSON.stringify({ source: source ? { kind: "git" } : null, selections, instructions_on: instructions }));
  const argv = () => calls.map(([a]) => a);
  return { repo, host, calls, argv, saved, save: (r: AbilityRecord) => saved.push(r), skit };
}

describe("resolveSkills", () => {
  test("expands a bundle, takes a skill's own frontmatter by default, and lets a later entry override it", () => {
    const repo = checkout();
    const lib = library(repo);
    assert.deepEqual(resolveSkills([{ use: "eng" }], lib, join(repo, "abilities", "coding")), {
      auto: ["feature", "verify"],
      manual: { architect: join(repo, "skills", "eng", "architect") },
    });
    assert.deepEqual(resolveSkills([{ use: "eng", invoke: "auto" }, { use: "feature", invoke: "manual" }], lib, join(repo, "abilities", "coding")), {
      auto: ["architect", "verify"],
      manual: { feature: join(repo, "skills", "eng", "feature") },
    });
  });

  test("names an entry the library does not have", () => {
    const repo = checkout();
    assert.throws(() => resolveSkills([{ use: "nope" }], library(repo), repo), { message: "no library skill or bundle is named nope" });
  });
});

describe("applyAbilities", () => {
  test("selects the auto skills from the checkout when skit has no source, keeps the manual ones apart, runs the machine steps from the package, and undoes all of it when the ability goes", async () => {
    const m = machine();
    const pkg = join(m.repo, "abilities", "coding");
    const installed = await applyAbilities(m.host, NO_ABILITIES, [CODING], m.save);
    assert.deepEqual(m.calls, [
      [["skit", "install", "verify", "land", "--no-instructions", "--source", m.repo], m.repo],
      [["make", "install"], pkg],
    ]);
    assert.deepEqual(installed, {
      abilities: [{ id: "coding", version: "1", remove: [["make", "remove"]], package: "abilities/coding", manual: { architect: join(m.repo, "skills", "eng", "architect"), feature: join(m.repo, "skills", "eng", "feature") } }],
      targets: ["verify", "land"],
      skit: true,
    });

    m.skit(["verify", "land"]);
    m.calls.length = 0;
    assert.deepEqual(await applyAbilities(m.host, installed, [CODING], m.save), installed);
    assert.deepEqual(m.calls, []);

    assert.deepEqual(await applyAbilities(m.host, installed, [], m.save), NO_ABILITIES);
    assert.deepEqual(m.calls, [[["make", "remove"], pkg], [["skit", "uninstall"], m.repo]]);
  });

  test("upgrading to a self-contained ability drops only its old selections and leaves user instructions alone", async () => {
    const m = machine();
    m.skit(["verify", "land", "notes"], true, true);
    const old: AbilityRecord = { abilities: [{ id: "coding", version: "3.1.0", remove: [], manual: { feature: "/old" } }], targets: ["verify", "land"], skit: false };
    const next = await applyAbilities(m.host, old, [{ ...CODING, version: "4.0.0", skills: [], machine: [] }], m.save);
    assert.deepEqual(m.argv(), [["skit", "remove", "verify", "land"]]);
    assert.deepEqual(next.targets, []);
    assert.deepEqual(next.abilities[0]?.manual, {});
  });

  test("moves a bot from a bundle selected whole to the skills its ability names", async () => {
    const m = machine();
    m.skit(["eng"]);
    const old: AbilityRecord = { abilities: [{ id: "coding", version: "2", remove: [["python3", "abilities/coding/gh.py", "uninstall"]] }], targets: ["eng"], skit: true };
    await applyAbilities(m.host, old, [CODING], m.save);
    assert.deepEqual(m.argv(), [["skit", "remove", "eng"], ["skit", "install", "verify", "land", "--no-instructions"], ["make", "install"]]);
  });

  test("runs an ability's old removal from the checkout when it was installed before packages", async () => {
    const m = machine();
    m.skit(["eng"]);
    await applyAbilities(m.host, { abilities: [{ id: "coding", version: "2", remove: [["python3", "abilities/coding/gh.py", "uninstall"]] }], targets: ["eng"], skit: true }, [], m.save);
    assert.deepEqual(m.calls[0], [["python3", "abilities/coding/gh.py", "uninstall"], m.repo]);
  });

  test("leaves skit on the machine once anything else is selected in it, even when the box brought it", async () => {
    const m = machine();
    m.skit(["verify", "seo"]);
    assert.deepEqual(await applyAbilities(m.host, { abilities: [], targets: ["verify"], skit: true }, [], m.save), { abilities: [], targets: [], skit: true });
    assert.deepEqual(m.argv(), [["skit", "remove", "verify"]]);
  });

  test("leaves a target the owner or the template selected, and never passes a source over skit's own", async () => {
    const m = machine();
    m.skit(["all", "verify"]);
    const installed = await applyAbilities(m.host, NO_ABILITIES, [CODING], m.save);
    assert.deepEqual(m.argv(), [["skit", "install", "land", "--no-instructions"], ["make", "install"]]);
    assert.deepEqual([installed.targets, installed.skit], [["land"], false]);

    m.skit(["all", "verify", "land"]);
    m.calls.length = 0;
    await applyAbilities(m.host, installed, [], m.save);
    assert.deepEqual(m.argv(), [["make", "remove"], ["skit", "remove", "land"]]);
  });

  test("turns off the library's global instructions once on a machine whose skit still places them", async () => {
    const m = machine();
    m.skit(["all", "verify", "land"], true, true);
    const installed = await applyAbilities(m.host, NO_ABILITIES, [CODING], m.save);
    assert.deepEqual(m.argv(), [["skit", "install", "--no-instructions"], ["make", "install"]]);
    assert.deepEqual([installed.targets, installed.skit], [[], false]);
  });

  test("runs a new version's machine steps again without its removal", async () => {
    const m = machine();
    m.skit(["verify", "land"]);
    const first = await applyAbilities(m.host, NO_ABILITIES, [CODING], m.save);
    m.calls.length = 0;
    const next = await applyAbilities(m.host, first, [{ ...CODING, version: "2", machine: [{ id: "previews", run: ["make", "install2"], undo: ["make", "remove2"] }] }], m.save);
    assert.deepEqual(m.argv(), [["make", "install2"]]);
    assert.deepEqual(next.abilities[0]!.remove, [["make", "remove2"]]);
  });

  test("a failed step throws with its output and keeps the targets it selected, so the next sync finishes it", async () => {
    const m = machine({ "make install": { code: 2, output: "no make\n" } });
    await assert.rejects(applyAbilities(m.host, NO_ABILITIES, [CODING], m.save), { message: "make install exited with 2: no make" });
    assert.deepEqual(m.saved.at(-1), { abilities: [], targets: ["verify", "land"], skit: true });
  });
});
