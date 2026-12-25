import { describe, expect, it } from "vitest";
import { previewKind, workspaceName } from "../src/preview";

describe("in-chat file previews", () => {
  it.each([
    ["clip.MP4", "video"], ["track.mp3", "audio"], ["report.Markdown", "markdown"], ["demo.htm", "html"],
    ["design.tsx", "react"], ["plan.mmd", "diagram"], ["plot.svg", "svg"], ["print.pdf", "pdf"], ["orders.csv", "table"],
    ["data.tsv", "table"], ["proposal.docx", "document"], ["budget.xlsx", "sheet"], ["deck.pptx", "slides"], ["code.ts", "code"], ["readme.txt", "text"], ["a.png", "image"],
    ["page.html.zip", undefined], ["binary", undefined], ["unknown.exe", undefined],
  ])("routes %s even when the bot sent a generic MIME type", (name, expected) => {
    expect(previewKind({ name, mime: "application/octet-stream" })).toBe(expected);
  });

  it("recognizes the path the box opens and an extensionless upload", () => {
    expect(workspaceName("notes/進度.md:12:3")).toBe("進度.md");
    expect(previewKind({ name: "進度.md", mime: "text/plain" })).toBe("markdown");
    expect(previewKind({ name: "audio", mime: "audio/wav" })).toBe("audio");
    expect(previewKind({ name: "video", mime: "video/x-unknown" })).toBeUndefined();
  });
});
