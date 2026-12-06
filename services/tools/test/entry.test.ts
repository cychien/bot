import { describe, expect, it } from "vitest";
import * as entry from "../src/index";

describe("the entry module", () => {
  it("exports only what workerd can take for an entrypoint: the handler and the Durable Object classes", () => {
    expect(Object.keys(entry).sort()).toEqual(["CodemodeRuntime", "ToolSession", "default"]);
  });
});
