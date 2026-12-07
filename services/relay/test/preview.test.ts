import { describe, expect, it } from "vitest";
import cases from "./fixtures/preview_marks.json";
import { previewLive } from "../src/preview";

describe("a pull request's preview mark, read as land_lib's policy reads it", () => {
  it.each(cases)("$name", ({ body, live }) => {
    expect(previewLive(body)).toBe(live);
  });
});
