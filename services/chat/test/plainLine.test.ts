import { describe, expect, it } from "vitest";
import { plainLine, plainLines } from "../src/plainLine";

describe("a line of Markdown as plain words", () => {
  it.each([
    ["正式的 `src/config.json`", "正式的 src/config.json"],
    ["改 `refund_summary.py` 和 `__init__.py`", "改 refund_summary.py 和 __init__.py"],
    ["Run `**/*.ts` through **the `lint` step**", "Run **/*.ts through the lint step"],
    ["see [the docs](https://example.com/a_b) __first__", "see the docs first"],
    ["**[Release 2.4](https://example.com)** is out", "Release 2.4 is out"],
    ["## Done", "Done"],
    ["> quoted   words", "quoted words"],
    ["- one item", "one item"],
    ["2 * 3 * 4 = 24, snake_case, #12 and a > b", "2 * 3 * 4 = 24, snake_case, #12 and a > b"],
    ["an open ** mark and a ` tick", "an open ** mark and a ` tick"],
    ["The numbers are in [sales.csv](outputs/sales.csv).", "The numbers are in sales.csv."],
    ["![A chart](<outputs/my chart.png> \"Sales\") of *last* week, _not_ this one", "A chart of last week, not this one"],
    ["這是*重點*喔", "這是重點喔"],
    ["*.ts, *.js, 5*3*2, _private and _other_", "*.ts, *.js, 5*3*2, _private and other"],
  ])("%s", (markdown, words) => expect(plainLine(markdown)).toBe(words));

  it("renders table values without spending a line on alignment syntax", () => {
    expect(plainLines("**車廂** | 票價\n:---|---:\n自由座 | **$1,445**\n\n今晚 | 明早")).toEqual(["車廂 自由座 · 票價 $1,445", "今晚 | 明早"]);
    expect(plainLines("| Item | Price |\n|---|---|\n| a\\|b | 5 |")).toEqual(["Item a|b · Price 5"]);
    expect(plainLines("```md\nA | B\n---|---\nC | D\n```")).toEqual(["A | B", "---|---", "C | D"]);
  });

  it("keeps the dots of a list and leaves out empty lines, rules and code fences", () => {
    expect(plainLines("## Two files changed\n\n- `a_b.py`\n* **README**\n\n---\n1. ship it\n```text\ngood morning\n```")).toEqual(["Two files changed", "• a_b.py", "• README", "1. ship it", "good morning"]);
  });
});
