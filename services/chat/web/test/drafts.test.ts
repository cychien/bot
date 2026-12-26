// What the owner is writing in each tab, and what a Stop puts back into it.
import { afterEach, describe, expect, it } from "vitest";
import { anyWritten, clearDraft, draftOf, editDraft, putBack, suggest } from "../src/drafts";

const file = (name: string, mime = "image/png") => ({ key: `att/brew/1/${name}`, name, mime, size: 3 });

describe("what the owner is writing", () => {
  afterEach(() => ["a", "b"].forEach(clearDraft));

  it("stays with its tab until it is sent, and only words or files count as written", () => {
    editDraft("a", { text: "For A" });
    editDraft("b", { text: " " });
    expect(draftOf("a").text).toBe("For A");
    expect(anyWritten()).toBe(true);
    clearDraft("a");
    expect(draftOf("a")).toMatchObject({ text: "", uploads: [] });
    expect(draftOf("b").text).toBe(" ");
    expect(anyWritten()).toBe(false);
  });

  it("gets the messages that were not read in front of what is typed, in the order they were sent, each with its files", () => {
    editDraft("a", { text: "typed since" });
    putBack({ tab: "a", text: "second", attachments: [file("two.png")] });
    putBack({ tab: "a", text: "first", attachments: [file("one.pdf", "application/pdf")] });
    const { text, uploads, placed } = draftOf("a");
    expect(text).toBe("first\nsecond\ntyped since");
    expect(uploads).toMatchObject([
      { name: "one.pdf", size: 3, preview: null, ref: file("one.pdf", "application/pdf") },
      { name: "two.png", size: 3, preview: "/v1/client/attachments/att%2Fbrew%2F1%2Ftwo.png", ref: file("two.png") },
    ]);
    expect(placed).toBe(2);
    expect(draftOf("b").text).toBe("");
  });

  it("gets words offered to them after what is typed", () => {
    suggest("a", "Remember that I like short answers.");
    expect(draftOf("a")).toMatchObject({ text: "Remember that I like short answers.", placed: 1 });
    suggest("a", "Every weekday at 9.");
    expect(draftOf("a")).toMatchObject({ text: "Remember that I like short answers.\nEvery weekday at 9.", placed: 2 });
  });

  it("gets back a message that was only files", () => {
    putBack({ tab: "a", text: "", attachments: [file("one.png")] });
    expect(draftOf("a")).toMatchObject({ text: "", uploads: [{ name: "one.png" }] });
    expect(anyWritten()).toBe(true);
  });
});
