import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { TurnReply } from "../src/reply.ts";

const LONG = "The checkout prices the cart, reserves stock, charges the card and writes the order. ".repeat(10).trim();
const LONG_ZH = "結帳先計價，再扣庫存，接著付款，最後才寫入訂單。".repeat(9);

function told(texts: (string | { answer: string })[], draft = ""): TurnReply {
  const reply = new TurnReply();
  for (const part of texts) {
    const text = typeof part === "string" ? part : part.answer;
    reply.hear({ t: "delta", turn: "t", text: text.slice(0, 5) });
    reply.hear({ t: "progress", turn: "t", steps: [{ kind: "text", text, answer: typeof part !== "string" }, { kind: "tool", name: "Bash", summary: "ls" }] });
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
    for (const answer of [LONG, LONG_ZH, "D06 和 D07 不連座。", "Sold out.", "查".repeat(200), "查".repeat(201)]) {
      assert.equal(told(["Reading.", { answer }, "Now the file.", "Saved."]).whole("Saved.", false), `${answer}\n\nSaved.`);
    }
  });

  it("says nothing twice when the closing message is the answer or repeats it", () => {
    assert.equal(told([{ answer: LONG }]).whole(LONG, false), LONG);
    assert.equal(told([{ answer: LONG }, { answer: `${LONG}\n\nSaved.` }]).whole(`${LONG}\n\nSaved.`, false), `${LONG}\n\nSaved.`);
  });

  it("keeps only standalone unphased answers across split tool events", () => {
    const reply = new TurnReply();
    const tool = { kind: "tool", name: "Read", summary: "seats" } as const;
    for (const [messageId, text] of [["m1", LONG], ["m2", "Only one seat."]] as const) {
      reply.hear({ t: "progress", turn: "t", messageId, steps: [{ kind: "text", text }] });
      reply.hear({ t: "progress", turn: "t", messageId: messageId === "m1" ? "m1" : "m3", steps: [tool] });
    }
    assert.equal(reply.whole("Attached.", false), "Only one seat.\n\nAttached.");
  });

  it("keeps consecutive standalone findings and ignores narration in a tool message", () => {
    const reply = new TurnReply();
    for (const text of ["No aisle seats.", "Two by the window."]) {
      reply.hear({ t: "progress", turn: "t", steps: [{ kind: "text", text }] });
    }
    reply.hear({ t: "progress", turn: "t", steps: [{ kind: "text", text: LONG }, { kind: "tool", name: "Write", summary: "map" }] });
    assert.equal(reply.whole("Attached.", false), "No aisle seats.\n\nTwo by the window.\n\nAttached.");
  });

  it("distinguishes a separate answer from a fragment of another number or word", () => {
    for (const [answer, closing] of [["12", "已匯出 312 筆。"], ["12", "12.5"], ["E1", "E10"], ["no", "none"]] as const) {
      assert.equal(told([{ answer }]).whole(closing, false), `${answer}\n\n${closing}`);
    }
    for (const [answer, closing] of [["12", "312 total, 12 pending."], ["E1", "請選 E1。"], ["Sold out.", "Sold out. Try tomorrow."]] as const) {
      assert.equal(told([{ answer }]).whole(closing, false), closing);
    }
  });

  it("leaves JSON intact after unclassified progress without guessing from brackets alone", () => {
    const turn = new TurnReply();
    turn.hear({ t: "progress", turn: "t", steps: [{ kind: "text", text: "Checking." }] });
    turn.hear({ t: "progress", turn: "t", steps: [{ kind: "tool", name: "Read", summary: "order" }] });
    for (const result of ['  {"ok":true}\n', '[{"a":1}]', "[]"]) {
      assert.equal(turn.whole(result, false), result);
      assert.equal(told([{ answer: "Totals" }]).whole(result, false), "Totals\n\n" + result);
    }
    for (const result of ["[report](file)", "{draft}", "[] followed by text"]) {
      assert.equal(turn.whole(result, false), "Checking.\n\n" + result);
    }
  });

  it("returns an exact closing message untouched", () => {
    assert.equal(told([]).whole('  {"a": 1}\n', false), '  {"a": 1}\n');
  });

  it("keeps what was on screen when a turn is cut short, and not a stray draft when it ends by itself", () => {
    assert.equal(told([], "Tea came to Taiwan").whole("", true), "Tea came to Taiwan");
    assert.equal(told([{ answer: LONG }], "Next, the").whole("", true), `${LONG}\n\nNext, the`);
    assert.equal(told(["Reading."]).whole("", true), "");
    const settled = told([]);
    settled.hear({ t: "progress", turn: "t", steps: [{ kind: "text", text: "Tea came to" }] });
    assert.equal(settled.whole("", true), "Tea came to");
    assert.equal(settled.whole("", false), "");
    assert.equal(told([], "half").whole("", false), "");
  });
});
