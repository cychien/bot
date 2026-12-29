// How the bot's words become messages, and what a turn looks like in the chat, each expected list written out by hand.
import { describe, expect, it } from "vitest";
import type { ProcessStep } from "../src/clientwire";
import { processOf } from "../src/model";
import { messagesIn, messagesSoFar, settled } from "../web/src/bubbles";
import { foldedBefore, isFolded, timeline } from "../web/src/timeline";

const LONG = "The checkout prices the cart, reserves stock and charges the card. ".repeat(12).trim();

describe("messages in a text", () => {
  it("sends each short paragraph on its own, and no more than four", () => {
    expect(messagesIn("")).toEqual([]);
    expect(messagesIn("Done.")).toEqual(["Done."]);
    expect(messagesIn("找到了。\n\n\n最便宜的是週三的班機。\n要我訂嗎？")).toEqual(["找到了。", "最便宜的是週三的班機。\n要我訂嗎？"]);
    expect(messagesIn("a\n\nb\n\nc\n\nd\n\ne\n\nf")).toEqual(["a", "b", "c", "d\n\ne\n\nf"]);
  });

  it("keeps a list, a quote, a table and code with the words that introduce them", () => {
    expect(messagesIn("Three left.\n\n- one\n- two\n\nWant them?")).toEqual(["Three left.\n\n- one\n- two", "Want them?"]);
    expect(messagesIn("See it.\n\n1. one\n\n2. two\n\nOk?")).toEqual(["See it.\n\n1. one\n\n2. two", "Ok?"]);
    expect(messagesIn("Run this.\n\n```sh\na\n\nb\n```\n\nThen tell me.")).toEqual(["Run this.\n\n```sh\na\n\nb\n```", "Then tell me."]);
    expect(messagesIn("Prices.\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\n> quoted\n\nOk?")).toEqual(["Prices.\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\n> quoted", "Ok?"]);
  });

  it("keeps what is one piece whole: a draft after a colon, a text with headings, a long paragraph", () => {
    expect(messagesIn("Here is the mail:\n\nHi Ana,\n\nThe order shipped.\n\nBest")).toEqual(["Here is the mail:\n\nHi Ana,\n\nThe order shipped.\n\nBest"]);
    expect(messagesIn("I compared them.\n\n## Price\n\nA is cheaper.\n\n## Quality\n\nB is better.")).toEqual(["I compared them.", "## Price\n\nA is cheaper.\n\n## Quality\n\nB is better."]);
    expect(messagesIn(`Short.\n\n${LONG}\n\nShort again.`)).toEqual(["Short.", `${LONG}\n\nShort again.`]);
  });

  it("keeps a letter whole without words before it, by its subject or a greeting that ends in a comma", () => {
    const letter = "主旨：付款提醒\n\n王小姐您好\n\n尾款還沒收到。\n\n謝謝";
    expect(messagesIn(letter)).toEqual([letter]);
    expect(messagesIn(`寫好了。\n\n${letter}`)).toEqual(["寫好了。", letter]);
    expect(messagesIn("**Subject:** Class moved\n\nHi all\n\nSee you on Friday.")).toEqual(["**Subject:** Class moved\n\nHi all\n\nSee you on Friday."]);
    expect(messagesIn("Dear Parents,\n\nThe class is cancelled.\n\nBest regards,\n\nMei")).toEqual(["Dear Parents,\n\nThe class is cancelled.\n\nBest regards,\n\nMei"]);
    expect(messagesIn("費用：4,800 元\n\n要我報名嗎？")).toEqual(["費用：4,800 元", "要我報名嗎？"]);
  });

  it("only ever adds to the last message it showed, however the text grows", () => {
    const text = `Found it.\n\nTwo ways:\n\n- fix the cart\n- drop it\n\n---\n\n\`\`\`ts\nconst a = 1;\n\nconst b = 2;\n\`\`\`\n\n1. or\n\nWhich one?\n\n## Why\n\n${LONG}\n\nOk?`;
    for (const whole of [text, text.slice(text.indexOf("- fix")), text.replace("ways:", "ways.").replace("---\n\n", ""), "Done.\n\nSubject: Class moved\n\nHi all,\n\nSee you.\n\nMei"]) {
      let shown: string[] = [];
      for (let end = 1; end <= whole.length; end++) {
        const now = messagesSoFar(whole.slice(0, end));
        shown.forEach((message, i) => (i === shown.length - 1 ? expect(now[i]?.startsWith(message)).toBe(true) : expect(now[i]).toBe(message)));
        shown = now;
      }
      messagesIn(whole).slice(0, shown.length).forEach((message, i) => expect(message.startsWith(shown[i]!)).toBe(true));
    }
  });

  it("shows a message as it is written, and waits with a mark that may still belong to the one before", () => {
    expect(messagesSoFar("Found")).toEqual(["Found"]);
    expect(messagesSoFar("Found it.\n\nTwo")).toEqual(["Found it.", "Two"]);
    expect(messagesSoFar("Found it.\n\n-")).toEqual(["Found it."]);
    expect(messagesSoFar("Found it.\n\n1.")).toEqual(["Found it."]);
    expect(messagesSoFar("Found it.\n\n- one")).toEqual(["Found it.\n\n- one"]);
  });

  it("draws bold, code and a link that are only begun as if they were finished", () => {
    expect(settled("It grew **a lot")).toBe("It grew **a lot**");
    expect(settled("It grew **a lot*")).toBe("It grew **a lot**");
    expect(settled("It grew **")).toBe("It grew ");
    expect(settled("Run `npm te")).toBe("Run `npm te`");
    expect(settled("Run `")).toBe("Run ");
    expect(settled("See [the pull")).toBe("See the pull");
    expect(settled("See [the pull](https://exa")).toBe("See the pull");
    expect(settled("**Done** with `a`, see [b](https://c.d).")).toBe("**Done** with `a`, see [b](https://c.d).");
    expect(settled("```md\n**not bold")).toBe("```md\n**not bold");
  });
});

describe("a turn in the chat", () => {
  const tool: ProcessStep = { kind: "tool", id: "t", name: "Read", summary: "a.ts", failed: false };
  const text = (words: string): ProcessStep => ({ kind: "text", text: words });
  const file = { key: "files/a/r.html", name: "r.html", mime: "text/html", size: 9 };
  const seen = (items: ReturnType<typeof timeline>) => items.map((item) => (item.kind === "words" ? item.text : item.kind === "file" ? item.file.name : item.id));

  it("starts a new message at each tool call, with files and cards where they came", () => {
    const steps = [text("Checking."), tool, text("Here is the report."), { kind: "file" as const, file }, { kind: "message" as const, id: 7 }, tool];
    expect(seen(timeline(steps, { draft: "One more thing.\n\nIt" }))).toEqual(["Checking.", "Here is the report.", "r.html", 7, "One more thing.", "It"]);
  });

  it("leaves asides about how the work goes among the steps", () => {
    const words = (text: string, answer: boolean) => ({ kind: "text" as const, text, answer, ...(!answer && { aside: true as const }) });
    const read = { kind: "tool" as const, id: "t", name: "Read", summary: "a.ts" };
    const steps = [words("No key was found, so I will look in the browser.", false), read, words("Your bill is $212.", true), read, words("Checking the total.", false)];
    const live = steps.map((step) => (step.kind === "tool" ? tool : step));
    expect(seen(timeline(live, {}))).toEqual(["Your bill is $212."]);
    expect(seen(timeline(live, { draft: "It is" }))).toEqual(["Your bill is $212.", "It is"]);
    const reply = "Your bill is $212.\n\nIt is mostly EC2.";
    const process = processOf([...steps, words("It is mostly EC2.", true)], reply)!;
    expect(seen(timeline(process.steps, { reply }))).toEqual(["Your bill is $212.", "It is mostly EC2."]);
    expect(process.steps.flatMap((step) => (step.kind === "text" ? [step.text] : []))).toEqual(["No key was found, so I will look in the browser.", "Checking the total."]);
  });

  it("shows them once the owner wrote during the turn, as they may be the answer", () => {
    const aside = (text: string): ProcessStep => ({ kind: "text", text, answer: false, aside: true });
    const after = (mark: ProcessStep) => seen(timeline([aside("Looking."), tool, mark, aside("About ten minutes."), tool], {}));
    expect(after({ kind: "message", id: 7, owner: true })).toEqual([7, "About ten minutes."]);
    expect(after({ kind: "message", id: 7 })).toEqual([7]);
  });

  it("keeps each message's key when the turn ends, so none is drawn anew", () => {
    const reply = "Fixed.\n\nWant me to ship it?";
    const live = timeline([text("Checking."), tool, text(reply)], {});
    const saved = timeline([text("Checking."), tool, { kind: "said", from: 0, to: reply.length }], { reply });
    expect(saved.map((item) => item.key)).toEqual(live.map((item) => item.key));
    expect(seen(saved)).toEqual(["Checking.", "Fixed.", "Want me to ship it?"]);
  });

  it("shows a finding once if the final message repeats it before the file confirmation", () => {
    const finding = "D06 和 D07 中間有走道。";
    const reply = [finding, "座位圖已附上。"].join("\n\n");
    const steps: ProcessStep[] = [
      { kind: "text", text: finding, answer: true }, tool,
      { kind: "file", file }, { kind: "said", from: 0, to: reply.length },
    ];
    expect(seen(timeline(steps, { reply }))).toEqual(["r.html", finding, "座位圖已附上。"]);
  });

  it.each([undefined, false, true])("keeps the complete reply when its first words repeat a step (answer %s)", (answer) => {
    for (const finding of ["D06 和 D07 有走道。", "Sold out.", "$1,445", "✅ 12/12", "**Done**", "17:05", "Beta 版僅限 macOS。", "1,099 円"]) {
      for (const reply of [finding, finding + "\n\n座位圖已附上。"]) {
        const process = processOf([
          { kind: "text", text: finding, answer },
          { kind: "tool", name: "Write", summary: "map" },
          { kind: "text", text: reply },
        ], reply)!;
        const items = timeline(process.steps, { reply });
        expect(seen(items)).toEqual(messagesIn(reply));
        expect(items[0]).toMatchObject({ passing: false });
      }
    }
  });

  it("keeps intentional repetition, replies to a new message and live drafts", () => {
    const words = "Still open.";
    const steps = [text(words), tool];
    const confirmed: ProcessStep = { kind: "text", text: words, answer: true };
    expect(seen(timeline([confirmed, tool, { kind: "message", id: 8 }], { reply: words }))).toEqual([words, 8, words]);
    expect(seen(timeline(steps, { draft: words }))).toEqual([words, words]);
    expect(seen(timeline([...steps, { kind: "message", id: 7 }], { reply: words }))).toEqual([words, 7, words]);
    expect(seen(timeline([...steps, { kind: "file", file }], { reply: words }))).toEqual([words, file.name, words]);
    expect(seen(timeline([], { reply: words + "\n\n" + words }))).toEqual([words, words]);
    expect(seen(timeline(steps, { reply: "Still open?" }))).toEqual([words, "Still open?"]);
  });

  it("shows every word of the reply, and a file no step mentions, for a turn saved before steps kept them", () => {
    expect(seen(timeline([tool], { reply: "Done.", files: [file] }))).toEqual(["Done.", "r.html"]);
    expect(seen(timeline([{ kind: "said", from: 6, to: 9 }], { reply: "One.\n\nTwo\n\nThree" }))).toEqual(["One.", "Two", "Three"]);
    expect(seen(timeline([{ kind: "file", file }], { reply: "Here.", files: [file] }))).toEqual(["r.html", "Here."]);
  });

  it("folds away the early passing words of a long turn, and never an answer", () => {
    const steps: ProcessStep[] = [
      { kind: "text", text: "Sold out.", answer: true }, tool,
      { kind: "text", text: LONG, answer: false }, tool,
      ...["two", "three", "four", "five", "six", "seven"].flatMap((words) => [text(words), tool]),
    ];
    const items = timeline(steps, {});
    const { before, messages } = foldedBefore(items);
    expect(messages).toBe(2);
    expect(seen(items.filter((item) => !isFolded(item, before)))).toEqual(["Sold out.", "three", "four", "five", "six", "seven"]);
    expect(foldedBefore(timeline(steps.slice(2, 14), {}))).toEqual({ before: 0, messages: 0 });
  });
});
