import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Commands, describe, installedSkills, skillDescription } from "../src/commands.ts";

function skills(): { home: string; project: string } {
  const root = mkdtempSync(join(tmpdir(), "commands-"));
  const home = join(root, "home");
  const project = join(root, "project");
  const write = (dir: string, name: string, body: string) => {
    mkdirSync(join(dir, name), { recursive: true });
    writeFileSync(join(dir, name, "SKILL.md"), body);
  };
  write(home, "seo-data", "---\nname: seo-data\ndescription: The shared data layer of the SEO skills.\n---\n\n# SEO data\n");
  write(home, "quoted", '---\nname: quoted\ndescription: "Says it in quotes."\n---\n');
  write(project, "deploy", "---\nname: deploy\ndescription: Ships this repository.\n---\n");
  write(home, "plain", "# No front matter\ndescription: not this\n");
  return { home, project };
}

test("a skill is described from the first SKILL.md that has a description", () => {
  const { home, project } = skills();
  assert.equal(skillDescription("seo-data", [project, home]), "The shared data layer of the SEO skills.");
  assert.equal(skillDescription("quoted", [home]), "Says it in quotes.");
  assert.equal(skillDescription("deploy", [home, project]), "Ships this repository.");
  assert.equal(skillDescription("plain", [home]), "");
  assert.equal(skillDescription("missing", [home]), "");
});

test("skills are offered with their description and Claude Code's own useful ones in its words, sorted, the rest left out", () => {
  const { home, project } = skills();
  assert.deepEqual(describe(["seo-data", "compact", "deploy", "heapdump", "clear", "color", "seo-data", "nameless"], ["seo-data", "deploy", "nameless"], [home, project]), [
    { name: "compact", description: "Summarize the conversation so far to free up context" },
    { name: "deploy", description: "Ships this repository." },
    { name: "nameless", description: "" },
    { name: "seo-data", description: "The shared data layer of the SEO skills." },
  ]);
});

test("the skills on disk are each folder with a SKILL.md, less one the owner may not type", () => {
  const { home, project } = skills();
  mkdirSync(join(home, "no-skill-md"));
  mkdirSync(join(home, "hidden"));
  writeFileSync(join(home, "hidden", "SKILL.md"), "---\nname: hidden\nuser-invocable: false\n---\n");
  mkdirSync(join(home, "manual"));
  writeFileSync(join(home, "manual", "SKILL.md"), "---\nname: manual\ndisable-model-invocation: true\n---\n");
  assert.deepEqual(installedSkills([home, project, join(home, "missing")]).sort(), ["deploy", "manual", "plain", "quoted", "seo-data"]);
});

test("the list goes out when it changes and again on every link open", () => {
  const { home } = skills();
  const sent: string[][] = [];
  const commands = new Commands([], [home], (list) => sent.push(list.map((c) => c.name)));
  commands.opened();
  commands.report(["seo-data"], ["seo-data"]);
  commands.report(["seo-data"], ["seo-data"]);
  commands.opened();
  commands.report(["seo-data", "compact"], ["seo-data"]);
  assert.deepEqual(sent, [["seo-data"], ["seo-data"], ["compact", "seo-data"]]);
});

test("a skill installed after its process started is offered at once, from disk", () => {
  const root = mkdtempSync(join(tmpdir(), "commands-"));
  const sent: string[][] = [];
  const commands = new Commands([root], [root], (list) => sent.push(list.map((c) => c.name)));
  commands.rescan();
  commands.report(["compact", "land"], ["land"]);
  mkdirSync(join(root, "land-setup"));
  writeFileSync(join(root, "land-setup", "SKILL.md"), "---\nname: land-setup\ndescription: Make a repository landable.\n---\n");
  commands.rescan();
  commands.report(["compact", "land"], ["land"]);
  assert.deepEqual(sent, [["compact", "land"], ["compact", "land", "land-setup"]]);
});

test("a cached process report cannot bring a paused skill back into the menu", () => {
  const { home } = skills();
  const saved = join(home, "commands.json");
  const sent: string[][] = [];
  const scan = () => new Commands([home], [home], (list) => sent.push(list.map(c => c.name)), saved);
  const commands = scan();
  commands.report(["compact", "seo-data"], ["seo-data"]);
  unlinkSync(join(home, "seo-data", "SKILL.md"));
  commands.rescan();
  scan().rescan();
  assert.deepEqual(sent.map(list => list.includes("seo-data")), [true, false, false]);
});

test("a new box offers what a process last named, with the skills on disk now, before any process runs", () => {
  const root = mkdtempSync(join(tmpdir(), "commands-"));
  const saved = join(root, "commands.json");
  new Commands([root], [root], () => {}, saved).report(["compact", "land"], ["land"]);
  mkdirSync(join(root, "land-setup"));
  writeFileSync(join(root, "land-setup", "SKILL.md"), "---\nname: land-setup\n---\n");
  const sent: string[][] = [];
  const restarted = new Commands([root], [root], (list) => sent.push(list.map((c) => c.name)), saved);
  restarted.rescan();
  restarted.opened();
  assert.deepEqual(sent, [["compact", "land", "land-setup"], ["compact", "land", "land-setup"]]);
  writeFileSync(saved, "not json");
  const unread = new Commands([root], [root], (list) => sent.push(list.map((c) => c.name)), saved);
  unread.rescan();
  assert.deepEqual(sent.slice(2), [["land-setup"]]);
});
