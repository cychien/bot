// The bot's settings on its machine: the bundle written into the bot's home, which every harness reads, with links
// for Claude Code's skills; what the last one wrote removed, the library's and the owner's own skills left alone, and
// the Desk told which revision the box holds.
import { BUCKY_RULES } from "../src/bucky.ts";
import { MEMORY_RULES, claudeArgs, codexOverrides } from "../src/home.ts";
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { BotBundle } from "../../chat/src/config.ts";
import { ConfigSync, type SyncedReport, applyBundle, configUrl, syncPaths } from "../src/sync.ts";

const skill = (name: string, text = `---\ndescription: ${name}\n---\n`, extra: { path: string; text: string }[] = []) => ({ name, description: name, files: [{ path: "SKILL.md", text }, ...extra] });
const bundle = (rev: number, skills: BotBundle["skills"], instructions = "Be brief."): BotBundle => ({ rev, profile: { name: "Brew", job: instructions }, instructions, skills, abilities: [] });

function machine() {
  const home = mkdtempSync(join(tmpdir(), "box-sync-"));
  const paths = syncPaths(home, join(home, ".agents", "box"));
  return { home, paths, skills: paths.home.skills, claude: paths.claudeSkills };
}

describe("applyBundle", () => {
  test("writes the role and skills once, retiring the previous bundle and its SOUL.md", () => {
    const { home, paths, skills, claude } = machine();
    mkdirSync(paths.home.root, { recursive: true });
    writeFileSync(join(paths.home.root, "SOUL.md"), "Old tone.");
    assert.equal(applyBundle(paths, bundle(3, [skill("weekly", undefined, [{ path: "references/notes.md", text: "n" }]), skill("draft")], "Be brief.")), null);
    assert.equal(readFileSync(join(home, ".agents", "AGENTS.md"), "utf8"), `# Brew\n\nBe brief.\n\n${BUCKY_RULES}\n\n${MEMORY_RULES}\n`);
    assert.equal(existsSync(join(home, ".agents", "SOUL.md")), false);
    assert.equal(readFileSync(join(skills, "weekly", "references", "notes.md"), "utf8"), "n");
    assert.equal(readlinkSync(join(claude, "weekly")), join(skills, "weekly"));
    assert.equal(readFileSync(join(claude, "weekly", "SKILL.md"), "utf8"), "---\ndescription: weekly\n---\n");
    assert.deepEqual(JSON.parse(readFileSync(paths.manifest, "utf8")), { homeVersion: 5, rev: 3, skills: ["weekly", "draft"], abilities: { abilities: [], targets: [], skit: false }, installs: [] });

    applyBundle(paths, bundle(4, [skill("weekly")], ""));
    assert.equal(existsSync(join(skills, "draft")), false);
    assert.equal(existsSync(join(claude, "draft")), false);
    assert.equal(existsSync(join(skills, "weekly", "references")), false);
    assert.equal(readFileSync(join(home, ".agents", "AGENTS.md"), "utf8"), `# Brew\n\n${BUCKY_RULES}\n\n${MEMORY_RULES}\n`);
    assert.equal(existsSync(join(home, ".agents", "SOUL.md")), false);
  });

  test("refreshes both harnesses from the Desk without touching legacy files", () => {
    const { home, paths } = machine();
    const index = join(home, ".agents", "memory", "MEMORY.md");
    mkdirSync(join(home, ".agents", "memory"), { recursive: true });
    writeFileSync(index, "# Memory\n- [Owner](owner.md): prefers Chinese\n");
    for (const [rev, fact] of ["Use euros", "Use dollars", ""].entries()) {
      applyBundle(paths, bundle(rev + 1, [], fact));
      const prompts = [claudeArgs(paths.home)[1]!, codexOverrides(paths.home)[0]!];
      for (const prompt of prompts) {
        assert.match(prompt, /change_setting/);
        assert.match(prompt, /list_settings/);
        assert.equal(prompt.includes("Use euros"), rev === 0);
        assert.equal(prompt.includes("Use dollars"), rev === 1);
        assert.doesNotMatch(prompt, /prefers Chinese/);
      }
    }
    assert.equal(readFileSync(index, "utf8"), "# Memory\n- [Owner](owner.md): prefers Chinese\n");
  });

  test("moves what an earlier box wrote for Claude Code alone into the home", () => {
    const { home, paths, skills, claude } = machine();
    const rules = join(home, ".claude", "rules", "bucky.md");
    mkdirSync(join(home, ".claude", "rules"), { recursive: true });
    writeFileSync(rules, "# Brew\n");
    mkdirSync(join(claude, "weekly"), { recursive: true });
    writeFileSync(join(claude, "weekly", "SKILL.md"), "old");
    mkdirSync(join(home, ".agents", "box"), { recursive: true });
    writeFileSync(paths.manifest, JSON.stringify({ rev: 1, skills: ["weekly"], abilities: { abilities: [], targets: [], skit: false } }));
    applyBundle(paths, bundle(2, [skill("weekly")]));
    assert.equal(existsSync(rules), false);
    assert.equal(lstatSync(join(claude, "weekly")).isSymbolicLink(), true);
    assert.equal(readFileSync(join(skills, "weekly", "SKILL.md"), "utf8"), "---\ndescription: weekly\n---\n");
  });

  test("leaves a skill the library installed and says so", () => {
    const { paths, skills } = machine();
    mkdirSync(join(skills, "land"), { recursive: true });
    writeFileSync(join(skills, "land", "SKILL.md"), "library");
    assert.equal(applyBundle(paths, bundle(2, [skill("land"), skill("weekly")])), "Skipped skills the library already installs: land.");
    assert.equal(readFileSync(join(skills, "land", "SKILL.md"), "utf8"), "library");
    applyBundle(paths, bundle(3, []));
    assert.equal(readFileSync(join(skills, "land", "SKILL.md"), "utf8"), "library");
    assert.equal(existsSync(join(skills, "weekly")), false);
  });

  test("leaves a skill of the owner's own in Claude Code's folder alone", () => {
    const { paths, skills, claude } = machine();
    mkdirSync(join(claude, "notes"), { recursive: true });
    writeFileSync(join(claude, "notes", "SKILL.md"), "mine");
    assert.equal(applyBundle(paths, bundle(2, [skill("notes")])), "Skipped skills the library already installs: notes.");
    assert.equal(readFileSync(join(claude, "notes", "SKILL.md"), "utf8"), "mine");
    assert.equal(existsSync(join(skills, "notes")), false);
  });

  test("says nothing of a library skill that holds the same files as the bundle's", () => {
    const { paths, skills } = machine();
    mkdirSync(join(skills, "teach", "scripts"), { recursive: true });
    writeFileSync(join(skills, "teach", "SKILL.md"), "---\ndescription: teach\n---\n");
    writeFileSync(join(skills, "teach", "scripts", "docs.py"), "print(1)\n");
    const teach = skill("teach", undefined, [{ path: "scripts/docs.py", text: "print(1)\n" }]);
    assert.equal(applyBundle(paths, bundle(2, [teach])), null);
    assert.equal(applyBundle(paths, bundle(3, [skill("teach", undefined, [{ path: "scripts/docs.py", text: "print(2)\n" }])])),
      "Skipped skills the library already installs: teach.");
    assert.equal(readFileSync(join(skills, "teach", "scripts", "docs.py"), "utf8"), "print(1)\n");
  });
});

describe("ConfigSync", () => {
  test("refreshes task and memory guidance on a box upgrade even at the same revision", async () => {
    const { paths } = machine();
    mkdirSync(join(paths.home.root, "box"), { recursive: true });
    writeFileSync(paths.manifest, JSON.stringify({ homeVersion: 4, rev: 5, skills: [] }));
    writeFileSync(paths.home.agents, "Save memories in files.");
    const sync = new ConfigSync(paths, { url: new URL("https://app.example.com/v1/box/config"), token: "t" }, () => {}, () => {}, (async () => Response.json(bundle(5, []))) as typeof fetch);
    sync.need(5);
    while (sync.busy()) await new Promise((r) => setTimeout(r, 1));
    const instructions = readFileSync(paths.home.agents, "utf8");
    assert.ok(instructions.includes(MEMORY_RULES));
    assert.ok(instructions.includes(BUCKY_RULES));
    assert.doesNotMatch(instructions, /Save memories in files/);
  });

  test("pulls the newest revision once, reports it, and answers a revision it holds at once", async () => {
    const { paths } = machine();
    const reports: SyncedReport[] = [];
    let applied = 0;
    const asked: string[] = [];
    const fetcher = (async (url: URL, init: RequestInit) => {
      asked.push(`${url.href} ${new Headers(init.headers).get("authorization")}`);
      return Response.json(bundle(7, [skill("weekly")]));
    }) as typeof fetch;
    const sync = new ConfigSync(paths, { url: configUrl(new URL("wss://app.example.com/v1/box/connect")), token: "bot-brew" }, (r) => reports.push(r), () => applied++, fetcher);
    sync.need(5);
    sync.need(7);
    while (sync.busy()) await new Promise((r) => setTimeout(r, 1));
    assert.deepEqual(asked, ["https://app.example.com/v1/box/config Bearer bot-brew"]);
    assert.deepEqual(reports, [{ t: "synced", rev: 7, ok: true, detail: null }]);
    assert.equal(applied, 1);
    sync.need(7);
    assert.deepEqual(reports.at(-1), { t: "synced", rev: 7, ok: true, detail: null });

    const restarted = new ConfigSync(paths, { url: new URL("https://app.example.com/v1/box/config"), token: "t" }, (r) => reports.push(r), () => applied++, fetcher);
    restarted.need(7);
    assert.equal(asked.length, 1);
  });

  test("installs the bundle's abilities before it holds the revision, and holds the old one while an ability fails", async () => {
    const { home, paths } = machine();
    const calls: string[][] = [];
    let setup = { code: 1, output: "no network" };
    const repo = join(home, "repo");
    mkdirSync(join(repo, "skills", "eng", "verify"), { recursive: true });
    writeFileSync(join(repo, "skills", "eng", "verify", "SKILL.md"), "---\nname: verify\n---\n");
    const host = { skit: ["skit"], skitState: join(home, "state.json"), checkout: repo, run: async (argv: string[]) => (calls.push(argv), argv[0] === "make" ? setup : { code: 0, output: "" }) };
    const coding = { id: "coding", version: "1", package: "abilities/coding", skills: [{ use: "eng" }], machine: [{ id: "previews", run: ["make", "install"], undo: ["make", "remove"] }], steps: [], targets: {} };
    const fetcher = (async () => Response.json({ ...bundle(4, []), abilities: [coding] })) as typeof fetch;
    const reports: SyncedReport[] = [];
    const sync = new ConfigSync(paths, { url: new URL("https://app.example.com/v1/box/config"), token: "t" }, (r) => reports.push(r), () => {}, fetcher, host);
    sync.need(4);
    while (sync.busy()) await new Promise((r) => setTimeout(r, 1));
    assert.deepEqual(reports, [{ t: "synced", rev: 4, ok: false, detail: "Could not apply settings: make install exited with 1: no network" }]);
    assert.deepEqual(JSON.parse(readFileSync(paths.manifest, "utf8")), { homeVersion: 0, rev: 0, skills: [], abilities: { abilities: [], targets: ["verify"], skit: true }, installs: [] });

    setup = { code: 0, output: "" };
    writeFileSync(host.skitState, JSON.stringify({ source: { kind: "git" }, selections: ["verify"], instructions_on: false }));
    sync.need(4);
    while (sync.busy()) await new Promise((r) => setTimeout(r, 1));
    assert.deepEqual(reports.at(-1), { t: "synced", rev: 4, ok: true, detail: null });
    assert.deepEqual(calls, [["skit", "install", "verify", "--no-instructions", "--source", repo], ["make", "install"], ["make", "install"]]);
    assert.deepEqual(JSON.parse(readFileSync(paths.manifest, "utf8")).abilities, { abilities: [{ id: "coding", version: "1", remove: [["make", "remove"]], package: "abilities/coding", manual: {} }], targets: ["verify"], skit: true });
  });

  test("reports a failed pull with the Desk's status", async () => {
    const { paths } = machine();
    const reports: SyncedReport[] = [];
    const sync = new ConfigSync(paths, { url: new URL("https://app.example.com/v1/box/config"), token: "t" }, (r) => reports.push(r), () => {}, (async () => new Response(null, { status: 403 })) as typeof fetch);
    sync.need(2);
    while (sync.busy()) await new Promise((r) => setTimeout(r, 1));
    assert.deepEqual(reports, [{ t: "synced", rev: 2, ok: false, detail: "Could not apply settings: the Desk answered 403" }]);
  });
});
