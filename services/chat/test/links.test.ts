import { describe, expect, it } from "vitest";
import { pastedFile, preview } from "../web/src/longText";
import { workspaceFileUrl, workspacePath } from "../web/src/links";

describe("a link in what a bot wrote", () => {
  it("names a file of the workspace when it is a path, however an agent writes one", () => {
    expect(["notes/hello.md", "./a.md", "/home/sprite/app/a.ts", "file:///home/sprite/a.ts", "a.ts#L42", "a.ts:12", "src/a.ts:12:3", "%E7%AD%86%E8%A8%98.md", "100%.md"].map(workspacePath)).toEqual([
      "notes/hello.md", "./a.md", "/home/sprite/app/a.ts", "/home/sprite/a.ts", "a.ts", "a.ts:12", "src/a.ts:12:3", "筆記.md", "100%.md",
    ]);
    expect(workspaceFileUrl("brew", "notes/a b.md")).toBe("/v1/client/bots/brew/file?path=notes%2Fa%20b.md");
  });

  it("leaves the web, mail and places on this page alone", () => {
    expect(["https://nodejs.org/en", "//cdn.example/x.js", "mailto:a@example.com", "javascript:alert(1)", "#user-content-fn-1", ""].map(workspacePath)).toEqual([null, null, null, null, null, null]);
  });
});

describe("a long message", () => {
  it("shows its start alone, and a message one can read past whole", () => {
    expect(preview("把這兩個檔案合併\n".repeat(5))).toBeNull();
    expect(preview("line\n".repeat(40))).toBe(`${"line\n".repeat(12).trimEnd()}…`);
    const long = preview("字".repeat(5000))!;
    expect(long).toBe(`${"字".repeat(1000)}…`);
    expect(preview(`${"x".repeat(999)}😀${"y".repeat(2000)}`)).toBe(`${"x".repeat(999)}…`);
  });

  it("becomes a file only past what one message holds", async () => {
    expect(pastedFile("Why does this fail?", "x".repeat(150_000))).toBeNull();
    const file = pastedFile("Why?", "x".repeat(199_997))!;
    expect([file.name, file.type, file.size]).toEqual(["pasted-text.txt", "text/plain", 199_997]);
  });
});
