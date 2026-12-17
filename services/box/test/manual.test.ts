// Skills only the owner starts: kept where no harness looks, beside links to every other skill so their sibling paths
// resolve, and started by the owner's /<name>, which every harness can follow.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { botHome } from "../src/home.ts";
import { mirrorManual, withManualSkill } from "../src/manual.ts";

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

  test("drops a manual skill that went and a link to a skill that went", () => {
    const { home, feature } = setup();
    mirrorManual(home, { feature });
    mirrorManual(home, {});
    assert.equal(existsSync(join(home.manual, "feature")), false);
    assert.equal(readlinkSync(join(home.manual, "land")), join(home.skills, "land"));
    assert.deepEqual(JSON.parse(readFileSync(join(home.manual, ".manual.json"), "utf8")), []);
  });
});

describe("withManualSkill", () => {
  test("turns /<manual skill> into an instruction any harness follows, and leaves anything else alone", () => {
    const { home, feature } = setup();
    mirrorManual(home, { feature });
    const path = join(home.manual, "feature", "SKILL.md");
    assert.equal(withManualSkill("/feature add a pricing page", home), `Follow the skill in ${path} for this: add a pricing page`);
    assert.equal(withManualSkill("/feature", home), `Follow the skill in ${path}.`);
    assert.deepEqual(withManualSkill([{ type: "text", text: "/feature fix it" }, { type: "text", text: "more" }], home), [
      { type: "text", text: `Follow the skill in ${path} for this: fix it` },
      { type: "text", text: "more" },
    ]);
    assert.equal(withManualSkill("/verify the build", home), "/verify the build");
    assert.equal(withManualSkill("please /feature", home), "please /feature");
  });
});
