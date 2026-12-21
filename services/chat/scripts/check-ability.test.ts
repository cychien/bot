// The package checker on a package broken where only its folder shows it: a skill the library lacks, a script it
// does not hold, and a path out of it.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkPackage } from "./check-ability.ts";

test("names what the package's folder and the library lack", () => {
  const root = mkdtempSync(join(tmpdir(), "check-ability-"));
  mkdirSync(join(root, "skills", "eng", "verify"), { recursive: true });
  writeFileSync(join(root, "skills", "eng", "verify", "SKILL.md"), "---\nname: verify\n---\n");
  const pkg = join(root, "abilities", "notes");
  mkdirSync(join(pkg, "scripts"), { recursive: true });
  writeFileSync(join(pkg, "scripts", "here.py"), "");
  writeFileSync(join(pkg, "ability.json"), JSON.stringify({
    format: 1, id: "notes", version: "1.0.0", name: "Notes", summary: "s", requires: {}, setup: [],
    skills: [{ use: "eng" }, { use: "verify", invoke: "manual" }, { use: "nope" }, { use: "./skills/mine", invoke: "manual" }],
    commands: { ok: { run: ["python3", "scripts/here.py"] }, gone: { run: ["python3", "scripts/missing.py"] }, out: { run: ["python3", "../../escape.py"] } },
  }));
  assert.deepEqual(checkPackage(pkg, root).map((line) => line.slice(pkg.length + "/ability.json: ".length)), [
    "skills[2]: the library has no skill or bundle named nope",
    "skills[3]: ./skills/mine has no SKILL.md in the package",
    "commands.gone: scripts/missing.py is not in the package",
    "commands.out: ../../escape.py is outside the package",
  ]);
});

test("names a sibling a skill uses that the ability does not bring", () => {
  const root = mkdtempSync(join(tmpdir(), "check-ability-"));
  const skill = (bundle: string, name: string, body = "") => {
    mkdirSync(join(root, "skills", bundle, name), { recursive: true });
    writeFileSync(join(root, "skills", bundle, name, "SKILL.md"), `---\nname: ${name}\n---\n${body}\n`);
  };
  skill("eng", "feature", "Run `../verify/scripts/verify.py`, reply per `../reply/SKILL.md`, profile with `../reflect/scripts/profile.py`.");
  skill("eng", "verify");
  skill("shared", "reply");
  skill("skill-master", "reflect");
  const pkg = join(root, "abilities", "notes");
  mkdirSync(pkg, { recursive: true });
  const write = (skills: unknown[]) =>
    writeFileSync(join(pkg, "ability.json"), JSON.stringify({ format: 1, id: "notes", version: "1.0.0", name: "Notes", summary: "s", requires: {}, setup: [], skills }));
  write([{ use: "eng" }]);
  assert.deepEqual(checkPackage(pkg, root).map((line) => line.slice(pkg.length + "/ability.json: ".length)), [
    "skills: feature uses ../reflect/, which this ability does not bring; add it to skills",
  ]);
  write([{ use: "eng" }, { use: "reflect", invoke: "manual" }]);
  assert.deepEqual(checkPackage(pkg, root), []);
});


test("a package can reference a private sibling without exposing a command", () => {
  const root = mkdtempSync(join(tmpdir(), "check-ability-"));
  const pkg = join(root, "abilities", "notes");
  mkdirSync(join(pkg, "skills", "write"), { recursive: true });
  writeFileSync(join(pkg, "ability.json"), JSON.stringify({
    format: 1, id: "notes", version: "1.0.0", name: "Notes", summary: "s", requires: {}, setup: [],
    skills: [{ use: "./skills/write", invoke: "manual", label: "Write a note" }],
  }));
  writeFileSync(join(pkg, "skills/write/SKILL.md"), "See ../format/SKILL.md");
  assert.match(checkPackage(pkg, root).join(" "), /format\/SKILL.md is missing/);
  mkdirSync(join(pkg, "skills", "format"));
  writeFileSync(join(pkg, "skills/format/SKILL.md"), "Use plain text.");
  assert.deepEqual(checkPackage(pkg, root), []);
});
