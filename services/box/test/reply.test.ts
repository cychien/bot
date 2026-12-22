import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { TurnReply } from "../src/reply.ts";

const LONG = "The checkout prices the cart, reserves stock, charges the card and writes the order. ".repeat(10).trim();
const LONG_ZH = "結帳先計價，再扣庫存，接著付款，最後才寫入訂單。".repeat(9);

function told(texts: string[], draft = ""): TurnReply {
  const reply = new TurnReply();
  for (const text of texts) {
    reply.hear({ t: "delta", turn: "t", text: text.slice(0, 5) });
    reply.hear({ t: "progress", turn: "t", steps: [{ kind: "text", text }, { kind: "tool", name: "Bash", summary: "ls" }] });
  }
  if (draft) reply.hear({ t: "delta", turn: "t", text: draft });
  return reply;
}

describe("what a turn told its owner", () => {
  it("is the closing message when the rest only said what comes next", () => {
    assert.equal(told(["I'll read the code first.", "Saved."]).whole("Saved.", false), "Saved.");
    assert.equal(told(["我會先沿著程式碼追蹤結帳請求，核對訂單寫入和錯誤處理。完整說明後，再把重點整理到文件。"]).whole("好了", false), "好了");
  });

  it("keeps an answer given before more work, in the order it was given, in any language", () => {
    for (const answer of [LONG, LONG_ZH]) {
      assert.equal(told(["Reading.", answer, "Now the file.", "Saved."]).whole("Saved.", false), `${answer}\n\nSaved.`);
    }
  });

  it("says nothing twice when the closing message is the answer or repeats it", () => {
    assert.equal(told([LONG]).whole(LONG, false), LONG);
    assert.equal(told([LONG, `${LONG}\n\nSaved.`]).whole(`${LONG}\n\nSaved.`, false), `${LONG}\n\nSaved.`);
  });

  it("returns an exact closing message untouched", () => {
    assert.equal(told([]).whole('  {"a": 1}\n', false), '  {"a": 1}\n');
  });

  it("keeps what was on screen when a turn is cut short, and not a stray draft when it ends by itself", () => {
    assert.equal(told([], "Tea came to Taiwan").whole("", true), "Tea came to Taiwan");
    assert.equal(told([LONG], "Next, the").whole("", true), `${LONG}\n\nNext, the`);
    assert.equal(told(["Reading."]).whole("", true), "");
    const settled = told([]);
    settled.hear({ t: "progress", turn: "t", steps: [{ kind: "text", text: "Tea came to" }] });
    assert.equal(settled.whole("", true), "Tea came to");
    assert.equal(settled.whole("", false), "");
    assert.equal(told([], "half").whole("", false), "");
  });
});
