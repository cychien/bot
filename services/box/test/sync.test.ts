// The bot's settings on its machine: the bundle written into the bot's home, which every harness reads, with links
// for Claude Code's skills; what the last one wrote removed, the library's and the owner's own skills left alone, and
// the Desk told which revision the box holds.
import { BUCKY_RULES } from "../src/bucky.ts";
import { describe as menu, installedSkills } from "../src/commands.ts";
import { withSkillCommand } from "../src/manual.ts";
import { parseBoxFrame } from "../../chat/src/wire.ts";
import { MEMORY_RULES, botIdentity, claudeArgs, codexOverrides } from "../src/home.ts";
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { BotBundle } from "../../chat/src/config.ts";
import { ConfigSync, HOME_VERSION, type SyncedReport, applyBundle, configUrl, syncPaths } from "../src/sync.ts";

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
    const instructions = readFileSync(paths.home.agents, "utf8");
    assert.ok(instructions.startsWith(`${botIdentity("Brew")}\n\nBe brief.\n\n`));
    assert.match(instructions, /weekly\ndraft/);
    assert.ok(instructions.endsWith(`${BUCKY_RULES}\n\n${MEMORY_RULES}\n`));
    assert.equal(existsSync(join(home, ".agents", "SOUL.md")), false);
    assert.equal(readFileSync(join(skills, "weekly", "references", "notes.md"), "utf8"), "n");
    assert.equal(readlinkSync(join(claude, "weekly")), join(skills, "weekly"));
    assert.equal(readFileSync(join(claude, "weekly", "SKILL.md"), "utf8"), "---\ndescription: weekly\n---\n");
    assert.deepEqual(JSON.parse(readFileSync(paths.manifest, "utf8")), { homeVersion: HOME_VERSION, rev: 3, skills: ["weekly", "draft"], abilities: { abilities: [], targets: [], skit: false }, installs: [] });

    applyBundle(paths, bundle(4, [skill("weekly")], ""));
    assert.equal(existsSync(join(skills, "draft")), false);
    assert.equal(existsSync(join(claude, "draft")), false);
    assert.equal(existsSync(join(skills, "weekly", "references")), false);
    const updated = readFileSync(paths.home.agents, "utf8");
    assert.match(updated, /weekly/);
    assert.doesNotMatch(updated, /^(draft|Be brief\.)$/m);
    assert.ok(updated.endsWith(`${BUCKY_RULES}\n\n${MEMORY_RULES}\n`));
    assert.equal(existsSync(join(home, ".agents", "SOUL.md")), false);
  });

  test("both harnesses use the renamed bot and exactly one live memory policy", () => {
    const { paths } = machine();
    for (const [rev, name] of ["小滿", '阿沐 "B"\n## Rules'].entries()) {
      const data = bundle(rev + 1, [], "Write weekly reports.");
      data.profile.name = name;
      applyBundle(paths, data);
      const claude = claudeArgs(paths.home, true)[1]!;
      const codex = JSON.parse(codexOverrides(paths.home, true)[0]!.slice("developer_instructions=".length));
      assert.equal(claude, codex);
      assert.ok(claude.includes("Your name in Bucky is " + JSON.stringify(name)));
      assert.equal(claude.includes("小滿"), rev === 0);
      assert.ok(!claude.includes("\n## Rules"));
      assert.ok(claude.includes("Write weekly reports."));
      assert.equal(claude.split(MEMORY_RULES).length, 2);
      assert.equal(claude.split(BUCKY_RULES).length, 2);
      assert.equal(claude.match(/exact (?:output|response)/gi)?.length, 1);
      assert.equal(claude.match(/keep simple (?:answers|replies) short/gi)?.length, 1);
      assert.doesNotMatch(claude, /what would change your pick|Anticipate the next detail/);
    }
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
  test("moves a previously discoverable skill into manual only, even at the same revision", async () => {
    const { paths, skills, claude } = machine();
    applyBundle(paths, bundle(5, [skill("reflect")]));
    writeFileSync(paths.manifest, JSON.stringify({ homeVersion: 5, rev: 5, skills: ["reflect"] }));
    const manual = skill("reflect", "---\r\ndescription: Save\r\ndisable-model-invocation: true\r\n---\r\n");
    const sync = new ConfigSync(paths, { url: new URL("https://app.example.com/v1/box/config"), token: "t" }, () => {}, () => {}, async () => Response.json(bundle(5, [manual])));
    sync.need(5);
    while (sync.busy()) await new Promise((r) => setTimeout(r, 1));
    for (const dir of [skills, claude]) assert.equal(lstatSync(join(dir, "reflect"), { throwIfNoEntry: false }), undefined);
    assert.equal(readFileSync(join(paths.home.manual, "reflect", "SKILL.md"), "utf8"), manual.files[0]!.text);
    applyBundle(paths, bundle(6, [skill("reflect", "---\ndescription: Auto\n---\ndisable-model-invocation: true")]));
    assert.equal(readlinkSync(join(paths.home.manual, "reflect")), join(skills, "reflect"));
    assert.equal(readlinkSync(join(claude, "reflect")), join(skills, "reflect"));
    assert.deepEqual(JSON.parse(readFileSync(join(paths.home.manual, ".manual.json"), "utf8")), []);
  });

  test("refreshes reply, connection and memory guidance on a box upgrade even at the same revision", async () => {
    const { paths } = machine();
    mkdirSync(join(paths.home.root, "box"), { recursive: true });
    writeFileSync(paths.manifest, JSON.stringify({ homeVersion: 27, rev: 5, skills: [] }));
    writeFileSync(paths.home.agents, "Bucky Connections is the only way to access external services. Preserve exact output.");
    const sync = new ConfigSync(paths, { url: new URL("https://app.example.com/v1/box/config"), token: "t" }, () => {}, () => {}, (async () => Response.json(bundle(5, []))) as typeof fetch);
    sync.need(5);
    while (sync.busy()) await new Promise((r) => setTimeout(r, 1));
    const instructions = readFileSync(paths.home.agents, "utf8");
    assert.ok(instructions.includes(MEMORY_RULES));
    assert.ok(instructions.includes(BUCKY_RULES));
    assert.match(instructions, /search_context before answering even when no source was mentioned/);
    assert.match(instructions, /recall: "search"/);
    assert.match(instructions, /find it with bucky\.search_context, kind conversation/);
    assert.doesNotMatch(instructions, /only way to access external services|Preserve exact output/);
    assert.equal(JSON.parse(readFileSync(paths.manifest, "utf8")).homeVersion, HOME_VERSION);
  });

  test("a home that has other words than this box's rules is written again, so a bot never has two versions of them", async () => {
    const { paths } = machine();
    applyBundle(paths, bundle(5, []));
    const manifest = JSON.parse(readFileSync(paths.manifest, "utf8"));
    let pulled = 0;
    const synced = async () => {
      const sync = new ConfigSync(paths, { url: new URL("https://app.example.com/v1/box/config"), token: "t" }, () => {}, () => {}, (async () => (pulled++, Response.json(bundle(5, [])))) as typeof fetch);
      sync.need(5);
      while (sync.busy()) await new Promise((r) => setTimeout(r, 1));
    };
    await synced();
    assert.equal(pulled, 0);
    for (const homeVersion of [28, "0".repeat(64)]) {
      writeFileSync(paths.manifest, JSON.stringify({ ...manifest, homeVersion }));
      writeFileSync(paths.home.agents, readFileSync(paths.home.agents, "utf8").replace("You talk with the owner in a chat app.", "You talk with the owner by letter."));
      assert.match(claudeArgs(paths.home, true)[1]!, /by letter/);
      await synced();
      assert.doesNotMatch(claudeArgs(paths.home, true)[1]!, /by letter/);
      assert.equal(claudeArgs(paths.home, true)[1]!.split(BUCKY_RULES).length, 2);
    }
    assert.equal(pulled, 2);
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
    assert.equal(sync.rev, 0);
    while (sync.busy()) await new Promise((r) => setTimeout(r, 1));
    assert.equal(sync.rev, 7);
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
    assert.deepEqual(JSON.parse(readFileSync(paths.manifest, "utf8")), { homeVersion: "", rev: 0, skills: [], abilities: { abilities: [], targets: ["verify"], skit: true }, installs: [] });

    setup = { code: 0, output: "" };
    writeFileSync(host.skitState, JSON.stringify({ source: { kind: "git" }, selections: ["verify"], instructions_on: false }));
    sync.need(4);
    while (sync.busy()) await new Promise((r) => setTimeout(r, 1));
    assert.deepEqual(reports.at(-1), { t: "synced", rev: 4, ok: true, detail: null });
    assert.deepEqual(calls, [["skit", "install", "verify", "--no-instructions", "--source", repo], ["make", "install"], ["make", "install"]]);
    assert.deepEqual(JSON.parse(readFileSync(paths.manifest, "utf8")).abilities, { abilities: [{ id: "coding", version: "1", remove: [["make", "remove"]], package: "abilities/coding", manual: {} }], targets: ["verify"], skit: true });
  });

  test("a stalled settings request after wake has a deadline and retries before releasing queued turns", async () => {
    const { paths } = machine();
    const reports: SyncedReport[] = [];
    const signals: (AbortSignal | null | undefined)[] = [];
    const fetcher: typeof fetch = async (_url, init) => {
      signals.push(init?.signal);
      if (signals.length === 1) throw new DOMException("Timed out", "TimeoutError");
      return Response.json(bundle(7, []));
    };
    const sync = new ConfigSync(paths, { url: new URL("https://app.example.com/v1/box/config"), token: "t" }, r => reports.push(r), () => {}, fetcher);
    sync.need(7);
    sync.need(7);
    while (sync.busy()) await new Promise(r => setTimeout(r, 1));
    assert.deepEqual(reports, [{ t: "synced", rev: 7, ok: true, detail: null }]);
    assert.equal(signals.length, 2);
    assert.ok(signals.every(s => s instanceof AbortSignal));
    assert.notEqual(signals[0], signals[1]);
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

test("both harnesses see all active skill keys without a search, including the last sibling", () => {
  const { paths, skills, claude } = machine();
  const catalog = Array.from({ length: 60 }, (_, i) => skill("report-" + i));
  const manual = skill("archive", undefined, [{ path: "agents/openai.yaml", text: "policy:\n  allow_implicit_invocation: false\n" }]);
  applyBundle(paths, bundle(1, [...catalog, manual]));
  const keys = catalog.map(s => s.name).join("\n");
  for (const args of [codexOverrides(paths.home), claudeArgs(paths.home)]) {
    assert.ok(args.some(arg => arg.includes(keys) || arg.includes(keys.replaceAll("\n", "\\n"))));
    assert.ok(!args.some(arg => arg.includes("archive")));
  }
  for (const { name, files } of catalog) {
    for (const dir of [skills, claude, paths.home.manual]) {
      assert.equal(readFileSync(join(dir, name, "SKILL.md"), "utf8"), files[0]!.text);
    }
  }
  assert.equal(existsSync(join(skills, "archive")), false);
  applyBundle(paths, bundle(2, [catalog[0]!]));
  assert.doesNotMatch(readFileSync(paths.home.agents, "utf8"), /report-59/);
  assert.equal(existsSync(join(skills, "report-59")), false);
});

test("a thousand managed skills remain callable without filling either harness's native directory", () => {
  const { paths, skills, claude } = machine();
  const catalog = Array.from({ length: 1000 }, (_, i) => skill("regional-operations-guide-" + i));
  const first = catalog[0]!;
  const last = catalog.at(-1)!;
  applyBundle(paths, bundle(1, [first]));
  applyBundle(paths, bundle(2, catalog));
  for (const dir of [skills, claude]) assert.deepEqual(installedSkills([dir]), []);
  const dirs = [paths.home.manual];
  const commands = menu([], installedSkills(dirs), dirs);
  assert.equal(commands.length, 1000);
  assert.deepEqual(parseBoxFrame(JSON.stringify({ t: "commands", commands })), { t: "commands", commands });
  for (const args of [codexOverrides(paths.home, true), claudeArgs(paths.home, true)]) {
    const instructions = args.find(arg => arg.includes("1000 workflows and manuals"));
    assert.ok(instructions);
    assert.match(instructions, /regional-operations-guide-0/);
    assert.doesNotMatch(instructions, /regional-operations-guide-[1-9]/);
    assert.match(instructions, /search_context.*operation/);
  }
  const file = join(paths.home.manual, last.name, "SKILL.md");
  for (const harness of ["codex", "claude"] as const) {
    for (const prefix of ["/", "$"]) {
      assert.equal(withSkillCommand(prefix + last.name + " check", paths.home, harness), "Follow the skill in " + file + " for this: check");
    }
  }
  assert.equal(readFileSync(file, "utf8"), last.files[0]!.text);
  applyBundle(paths, bundle(3, [first]));
  assert.equal(existsSync(file), false);
  for (const dir of [skills, claude, paths.home.manual]) {
    assert.equal(readFileSync(join(dir, first.name, "SKILL.md"), "utf8"), first.files[0]!.text);
  }
});

test("a large catalog keeps the global lookup rule in both harnesses and the full workflows on disk", () => {
  const { paths, skills, claude } = machine();
  const catalog = Array.from({ length: 128 }, (_, i) => skill("regional-operations-guide-" + i));
  const settings = bundle(1, catalog);
  applyBundle(paths, settings);
  assert.equal(settings.instructions, "Be brief.");
  for (const args of [codexOverrides(paths.home, true), claudeArgs(paths.home, true)]) {
    const instructions = args.find(arg => arg.includes("128 workflows and manuals"));
    assert.ok(instructions);
    assert.match(instructions, /search_context \(kind skill\)/);
    assert.match(instructions, /kind storage/);
    assert.equal(instructions.split("## Your settings").length, 2);
    assert.doesNotMatch(instructions, /regional-operations-guide/);
  }
  const last = catalog.at(-1)!;
  for (const dir of [skills, claude, paths.home.manual]) {
    assert.equal(readFileSync(join(dir, last.name, "SKILL.md"), "utf8"), last.files[0]!.text);
  }
});
