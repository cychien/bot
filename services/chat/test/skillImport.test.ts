import { zipSync } from "fflate";
import { describe, expect, it, vi } from "vitest";
import { parseChange, type Settings } from "../src/config";
import { MAX_SKILL_BYTES, MAX_SKILL_FILES, parseSkill } from "../src/skill";
import { editableSkillFiles, filePathProblem, importSkill, supportingFiles } from "../web/src/skillImport";
import { Box, call, fakeWorld, reset, tick } from "./harness";

const manifest = '---\r\nname: "weekly-report"\r\ndescription: Sum up the week.\r\n---\r\n';
const encode = (text: string) => new TextEncoder().encode(text);

function source(path: string, data: string | Uint8Array) {
  const bytes = typeof data === "string" ? encode(data) : data;
  return {
    name: path.split("/").at(-1)!,
    webkitRelativePath: path.includes("/") ? path : "",
    size: bytes.length,
    arrayBuffer: async () => bytes.slice().buffer,
  };
}

describe("supporting files in the skill editor", () => {
  const draft = [{ path: "SKILL.md", text: manifest }, { path: "scripts/report.py", text: "print(1)" }];

  it("keeps the Codex policy on import and save while showing other files in the same directory", async () => {
    const policy = { path: "agents/openai.yaml", text: "policy:\n  allow_implicit_invocation: false\n" };
    const notes = { path: "agents/notes.md", text: "Notes" };
    const { files } = await importSkill([draft[0], policy, notes].map(file => source(`report/${file.path}`, file.text)));
    const visible = editableSkillFiles(files);
    expect(visible).toEqual([draft[0], notes]);
    expect(filePathProblem(policy.path, [])).toMatch(/reserved/);
    const edited = files.map(file => file === visible[1] ? { ...file, text: "New notes" } : file);
    expect(parseSkill(edited)).toMatchObject({ files: [draft[0], { ...notes, text: "New notes" }, policy] });
  });

  it("allows folders and rejects duplicate names, unsafe paths and file/folder conflicts before saving", () => {
    const paths = draft.map(file => file.path);
    expect(filePathProblem("scripts/new-file.ts", paths)).toBeNull();
    expect(filePathProblem("references/docs/v2.0/header.md", paths)).toBeNull();
    for (const path of ["SKILL.md", "skill.MD", "SCRIPTS/report.py", "Scripts", "SKILL.md/notes", "scripts/report.py/out"]) {
      expect(filePathProblem(path, paths)).toMatch(/conflict/);
      expect(parseSkill([...draft, { path, text: "" }])).toBe("Conflicting file names.");
    }
    for (const path of ["../danger", ".env", "scripts//x", "/x", "a/..", "x".repeat(101)]) {
      expect(filePathProblem(path, paths)).toBeTruthy();
    }
  });

  it("adds UTF-8 files without requiring a second manifest or renaming Markdown", async () => {
    const files = await supportingFiles(draft, [source("notes.md", "筆記\r\n"), source("config.yml", "debug: true")]);
    expect(files).toEqual([{ path: "notes.md", text: "筆記\r\n" }, { path: "config.yml", text: "debug: true" }]);
    expect(parseSkill([...draft, ...files])).toEqual({ description: "Sum up the week.", files: [...draft, ...files] });
  });

  it("keeps the draft intact on failed uploads and checks remaining capacity before reading", async () => {
    const original = structuredClone(draft);
    const unread = { ...source("extra", ""), arrayBuffer: vi.fn(async () => { throw new Error("unexpected read"); }) };
    await expect(supportingFiles(draft, [unread, source("Skill.md", "")])).rejects.toThrow(/conflict/);
    await expect(supportingFiles(draft, [unread, source("EXTRA", "")])).rejects.toThrow(/conflict/);
    await expect(supportingFiles(draft, [unread, source("icon", new Uint8Array(MAX_SKILL_BYTES))])).rejects.toThrow(/400,000/);
    await expect(supportingFiles(draft, Array(MAX_SKILL_FILES - 1).fill(unread))).rejects.toThrow(/40 files/);
    expect(unread.arrayBuffer).not.toHaveBeenCalled();
    await expect(supportingFiles(draft, [source("notes.txt", "valid"), source("bad", new Uint8Array([0]))])).rejects.toThrow(/UTF-8/);
    expect(draft).toEqual(original);
  });
});

describe("skill import", () => {
  const files = [
    { path: "SKILL.md", text: manifest },
    { path: "references/format.md", text: "每週摘要" },
    { path: "scripts/build.py", text: "print('report')" },
  ];

  it("preserves relative paths and text from a folder or ZIP in one bot setting", async () => {
    const paths = files.map((f) => ({ ...f, path: "export/" + f.path })).reverse();
    const zip = zipSync({
      ...Object.fromEntries(paths.map((f) => [f.path, encode(f.text)])),
      "__MACOSX/export/._SKILL.md": new Uint8Array([0]),
      "export/.DS_Store": new Uint8Array([0]),
    });
    for (const sources of [paths.map((f) => source(f.path, f.text)), [source("export.zip", zip)], [source("export.skill", zip)]]) {
      const skill = await importSkill(sources);
      expect(skill).toEqual({ key: "weekly-report", files });
      const item = { kind: "skill", key: skill.key, body: { files: skill.files } };
      expect(parseChange("test", { op: "put", item })).toEqual({ op: "put", item: { ...item, body: { description: "Sum up the week.", files } } });
    }
  });

  it("delivers the whole imported skill through the settings route to the bot", async ({ onTestFinished }) => {
    onTestFinished(() => {
      vi.restoreAllMocks();
      vi.useRealTimers();
    });
    await reset();
    fakeWorld();
    await Box.connect("bot-brew", { caps: ["config"] });
    await tick(0);
    const zip = zipSync(Object.fromEntries(files.map((f) => [`weekly-report/${f.path}`, encode(f.text)])));
    const imported = await importSkill([source("weekly-report.zip", zip)]);
    const route = "/v1/client/bots/brew-site/info";
    const { rev } = await (await call(route, { session: "cs_phone" })).json<Settings>();
    const change = { op: "put", item: { kind: "skill", key: imported.key, body: { files: imported.files } } };
    const result = await call(route, { session: "cs_phone", method: "POST", body: JSON.stringify({ request: crypto.randomUUID(), base: rev, change }) });
    expect(result.status).toBe(200);
    const bundle = await call("/v1/box/config", { headers: { authorization: "Bearer bot-brew" }, origin: null });
    expect(await bundle.json()).toMatchObject({ skills: [{ name: "weekly-report", description: "Sum up the week.", files }] });
  });

  it("accepts loose files, a single Markdown file and ZIPs without a wrapper folder", async () => {
    const loose = [source("notes.txt", "notes"), source("skill.md", manifest)];
    expect((await importSkill(loose)).files.map((f) => f.path)).toEqual(["SKILL.md", "notes.txt"]);
    expect((await importSkill([source("standalone.md", manifest)])).files).toEqual([files[0]]);
    const zipped = zipSync({ "SKILL.md": encode("---\ndescription: Write reports\n---\n") });
    expect((await importSkill([source("report.zip", zipped)])).key).toBe("report");
  });

  it("rejects ambiguous roots and conflicting paths instead of dropping files", async () => {
    for (const paths of [
      ["no-skill.txt"], ["a/SKILL.md", "b/SKILL.md"], ["a/SKILL.md", "outside.txt"],
      ["SKILL.md", "Notes.md", "notes.md"], ["SKILL.md", "assets", "assets/doc.txt"],
    ]) {
      await expect(importSkill(paths.map((path) => source(path, manifest)))).rejects.toThrow();
    }
  });

  it("rejects traversal, hidden secrets, binary files and invalid archives", async () => {
    for (const path of ["../SKILL.md", "/SKILL.md", "a/../example", ".env", "x\\y"]) {
      const zip = zipSync({ "SKILL.md": encode(manifest), [path]: encode("ignored") });
      await expect(importSkill([source("unsafe.zip", zip)])).rejects.toThrow();
    }
    for (const bytes of [[0, 1], [255, 254]]) {
      await expect(importSkill([source("SKILL.md", manifest), source("icon", new Uint8Array(bytes))])).rejects.toThrow(/UTF-8/);
    }
    await expect(importSkill([source("broken.zip", "not zip")])).rejects.toThrow();
  });

  it("checks byte and file limits before reading a folder or expanding a compressed entry", async () => {
    const huge = encode("字".repeat(Math.ceil(MAX_SKILL_BYTES / 3)));
    const file = source("SKILL.md", huge);
    const zip = zipSync({ "SKILL.md": huge });
    await expect(importSkill([source("huge.zip", zip)])).rejects.toThrow(/400,000/);
    await expect(importSkill([{ ...file, arrayBuffer: async () => { throw new Error("unexpected read"); } }])).rejects.toThrow(/400,000/);
    const many = Array.from({ length: MAX_SKILL_FILES }, (_, i) => source(`${i}.txt`, ""));
    await expect(importSkill([source("SKILL.md", manifest), ...many])).rejects.toThrow(/40 files/);
  });
});
