// Skills only the owner starts: kept where no harness looks, beside links to every other skill so their sibling paths
// resolve, and started by the owner's /<name>, which every harness can follow.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { botHome } from "../src/home.ts";
import { mirrorManual, withSkillCommand } from "../src/manual.ts";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "bot-manual-"));
  const home = botHome(dir);
  const skill = (root: string, name: string) => {
    mkdirSync(join(root, name), { recursive: true });
    writeFileSync(join(root, name, "SKILL.md"), `---\nname: ${name}\n---\nSee ../verify/SKILL.md\n`);
    return join(root, name);
  };
  skill(home.skills, "verify");
  skill(home.skills, "land");
  const feature = skill(join(dir, "library", "eng"), "feature");
  return { dir, home, feature };
}

describe("mirrorManual", () => {
  test("puts each manual skill beside a link to every other skill, so its ../ paths resolve", () => {
    const { home, feature } = setup();
    mirrorManual(home, { feature });
    assert.equal(readlinkSync(join(home.manual, "feature")), feature);
    assert.equal(readlinkSync(join(home.manual, "verify")), join(home.skills, "verify"));
    assert.equal(readFileSync(join(home.manual, "feature", "..", "verify", "SKILL.md"), "utf8").startsWith("---\nname: verify"), true);
    assert.deepEqual(JSON.parse(readFileSync(join(home.manual, ".manual.json"), "utf8")), ["feature"]);
  });

  test("replaces an ability link with the owner's copy without writing through the link", () => {
    const { home, feature } = setup();
    mirrorManual(home, { feature });
    const original = readFileSync(join(feature, "SKILL.md"), "utf8");
    mirrorManual(home, { feature: [{ path: "SKILL.md", text: "owner" }] });
    assert.equal(readFileSync(join(home.manual, "feature", "SKILL.md"), "utf8"), "owner");
    assert.equal(readFileSync(join(feature, "SKILL.md"), "utf8"), original);
    mirrorManual(home, { feature });
    assert.equal(readlinkSync(join(home.manual, "feature")), feature);
  });

  test("drops a manual skill that went and a link to a skill that went", () => {
    const { home, feature } = setup();
    mirrorManual(home, { feature });
    mirrorManual(home, {});
    assert.equal(existsSync(join(home.manual, "feature")), false);
    assert.equal(readlinkSync(join(home.manual, "land")), join(home.skills, "land"));
    assert.deepEqual(JSON.parse(readFileSync(join(home.manual, ".manual.json"), "utf8")), []);
  });
});

describe("withSkillCommand", () => {
  test("expands manual skills on both harnesses and uses each harness's syntax for installed skills", () => {
    const { home, feature } = setup();
    mirrorManual(home, { feature });
    const path = join(home.manual, "feature", "SKILL.md");
    assert.equal(withSkillCommand("/feature add a pricing page", home, "claude"), `Follow the skill in ${path} for this: add a pricing page`);
    assert.equal(withSkillCommand("/feature", home, "codex"), `Follow the skill in ${path}.`);
    assert.deepEqual(withSkillCommand([{ type: "text", text: "/feature fix it" }, { type: "text", text: "more" }], home, "codex"), [
      { type: "text", text: `Follow the skill in ${path} for this: fix it` },
      { type: "text", text: "more" },
    ]);
    assert.equal(withSkillCommand("/verify the build", home, "claude"), "/verify the build");
    assert.equal(withSkillCommand("/verify the build", home, "codex"), "$verify the build");
    assert.equal(withSkillCommand("please /feature", home, "codex"), "please /feature");
    assert.equal(withSkillCommand("/reflect", home, "codex"), "/reflect");
    assert.equal(withSkillCommand("$feature edit", home, "codex"), `Follow the skill in ${path} for this: edit`);
    assert.equal(withSkillCommand("/feature /feature edit", home, "claude"), `Follow the skill in ${path} for this: Follow the skill in ${path} for this: edit`);
    assert.equal(withSkillCommand("/feature /verify the build", home, "codex"), `Follow the skill in ${path} for this: $verify the build`);
    assert.equal(withSkillCommand("/feature /reflect", home, "claude"), `Follow the skill in ${path} for this: /reflect`);
    for (const text of ["$feature-more", "try $feature", "/feature?", "run /feature now", "feature"]) {
      assert.equal(withSkillCommand(text, home, "codex"), text);
    }
  });
});
