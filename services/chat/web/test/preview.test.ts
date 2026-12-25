import { describe, expect, it } from "vitest";
import { ATTACHMENT_MAX_BYTES } from "../../src/clientwire";
import { previewKind, workspaceName } from "../src/preview";
import { fileSize } from "../src/uploads";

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

  it("shows a large file only where the browser reads it piece by piece", () => {
    const large = (name: string) => previewKind({ name, size: ATTACHMENT_MAX_BYTES + 1 });
    expect(["a.mp4", "a.mp3", "a.pdf", "a.png"].map(large)).toEqual(["video", "audio", "pdf", "image"]);
    expect(["a.csv", "a.xlsx", "a.md", "a.html", "a.docx"].map(large)).toEqual(Array(5).fill(undefined));
    expect(previewKind({ name: "a.csv", size: ATTACHMENT_MAX_BYTES })).toBe("table");
    expect([900, 30.5 * 1024 ** 2, 1024 ** 3].map(fileSize)).toEqual(["900 B", "30.5 MB", "1.0 GB"]);
  });
});
