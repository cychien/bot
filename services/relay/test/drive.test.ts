// The stack rule's cases: each is the rule for one landing, written before the code that meets it.
import { describe, expect, it } from "vitest";
import cases from "./fixtures/drive_cases.json";
import { type Action, type Block, type Landing, drive } from "../src/drive";

interface Case {
  name: string;
  landing: Landing;
  actions: Action[];
}

const BLOCKS: readonly (Block | null)[] = [null, "closed", "parked", "conflict", "red", "answer", "stale", "regate", "held"];
const ACTIONS: readonly Action["action"][] = ["update-branch", "rebase-stack", "request-review", "arm-frontier", "merge-frontier", "disarm"];
const LAYER_FIELDS = ["armed", "asked", "behind", "block", "head", "number", "pending"];

/** The fixture is JSON, so its literal fields arrive as `string`: this is the one place it is read as the rule's types,
 * and the first test checks every value the cast assumed. */
const CASES = cases as unknown as Case[];

describe("the stack rule's cases", () => {
  it.each(CASES)("is written in the shared vocabulary: $name", ({ landing, actions }) => {
    expect(landing.layers.length).toBeGreaterThan(0);
    for (const layer of landing.layers) {
      expect(Object.keys(layer).sort()).toEqual(LAYER_FIELDS);
      expect(BLOCKS).toContain(layer.block);
    }
    for (const action of actions) expect(ACTIONS).toContain(action.action);
  });

  it.each(CASES)("drive gives its actions: $name", ({ landing, actions }) => {
    expect(drive(landing)).toEqual(actions);
  });
});
