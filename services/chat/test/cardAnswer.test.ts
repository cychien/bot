import { describe, expect, it } from "vitest";
import { pickedOptions } from "../web/src/cardAnswer";

describe("the options an answer picked", () => {
  const options = ["Open it now", "Let me review first", "Not yet"];

  it("finds a single choice", () => {
    expect(pickedOptions(options, "Not yet", false)).toEqual(["Not yet"]);
    expect(pickedOptions(options, "Not yet", true)).toEqual(["Not yet"]);
  });

  it("finds every choice of a card that takes several", () => {
    expect(pickedOptions(options, "Open it now, Not yet", true)).toEqual(["Open it now", "Not yet"]);
    expect(pickedOptions(options, "Open it now, Not yet", false)).toBeNull();
  });

  it("keeps options apart when one holds a comma or is part of another", () => {
    expect(pickedOptions(["Red, warm", "Blue"], "Red, warm, Blue", true)).toEqual(["Red, warm", "Blue"]);
    expect(pickedOptions(["Red", "Dark Red"], "Dark Red", true)).toEqual(["Dark Red"]);
  });

  it("leaves an answer in the owner's own words alone", () => {
    expect(pickedOptions(options, "Not yet, wait for Monday", true)).toBeNull();
    expect(pickedOptions(options, "", true)).toBeNull();
  });
});
