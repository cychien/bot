import { describe, expect, it } from "vitest";
import { fileInSkill, isCode, libraryPlace, libraryUrl, skillTemplate, skillsOf, syncSummary } from "../web/src/libraryModel";

const entry = (path: string) => ({ path, sha: "a".repeat(40), size: 10 });

describe("the library's model", () => {
  it("groups skill files by bundle and name, SKILL.md first, and leaves the AGENTS.md out", () => {
    const skills = skillsOf([
      entry("skills/seo/brief/SKILL.md"),
      entry("global/AGENTS.md"),
      entry("skills/eng/verify/scripts/run.py"),
      entry("skills/eng/verify/SKILL.md"),
      entry("skills/eng/verify/references/a.md"),
    ]);
    expect(skills.map((s) => [s.dir, s.files.map((f) => f.path)])).toEqual([
      ["skills/eng/verify", ["skills/eng/verify/SKILL.md", "skills/eng/verify/references/a.md", "skills/eng/verify/scripts/run.py"]],
      ["skills/seo/brief", ["skills/seo/brief/SKILL.md"]],
    ]);
  });

  it("takes a new file's path only inside the skill, never a hidden git folder, a cache, or a way out", () => {
    const [skill] = skillsOf([entry("skills/eng/verify/SKILL.md")]);
    expect(fileInSkill(skill!, "references/notes.md")).toBe("skills/eng/verify/references/notes.md");
    expect(fileInSkill(skill!, "/scripts/run.sh")).toBe("skills/eng/verify/scripts/run.sh");
    for (const bad of ["", "../x/SKILL.md", "a/../../b", ".git/config", "__pycache__/a", "a.pyc", "a b.md", "a//b"]) expect(fileInSkill(skill!, bad)).toBeNull();
  });

  it("edits prose in the app's font and everything else as code", () => {
    expect([isCode("global/AGENTS.md"), isCode("skills/a/b/SKILL.md"), isCode("x/notes.txt"), isCode("x/run.py"), isCode("x/config.yaml")]).toEqual([false, false, false, true, true]);
  });

  it("writes a new skill's SKILL.md with its frontmatter", () => {
    expect(skillTemplate("weekly-report", "  Write the weekly\nreport. ")).toBe("---\nname: weekly-report\ndescription: Write the weekly report.\n---\n\n# Weekly Report\n");
  });

  it("round-trips every place through its URL", () => {
    for (const place of [{ kind: "index" }, { kind: "skill", dir: "skills/eng/verify" }, { kind: "file", path: "skills/eng/verify/scripts/run.sh", fresh: true }, { kind: "file", path: "global/AGENTS.md", fresh: false }] as const) {
      const url = new URL(libraryUrl(place), "https://app.example");
      expect(libraryPlace(url.pathname, url.search)).toEqual(place);
    }
    expect(libraryPlace("/bots/x", "")).toBeNull();
  });

  it("says whether the bots hold the last save", () => {
    const bot = (state: "synced" | "pending" | "failed") => ({ bot: state, name: state, state, detail: null });
    expect(syncSummary(null)).toBeNull();
    expect(syncSummary({ commit: null, bots: [bot("synced")] })).toBeNull();
    expect(syncSummary({ commit: "c", bots: [bot("synced"), bot("pending")] })).toBe("Updating 1 of 2 bots…");
    expect(syncSummary({ commit: "c", bots: [bot("failed"), bot("pending")] })).toBe("1 of 2 bots could not update");
    expect(syncSummary({ commit: "c", bots: [bot("synced")] })).toBe("Every bot has the latest version");
  });
});
