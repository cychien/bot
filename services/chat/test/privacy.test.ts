// The privacy policy promises what the code does, so the two change together.
import { describe, expect, it } from "vitest";
import { TRANSCRIPT_TTL_MS } from "../src/desk";

const [policy] = Object.values(import.meta.glob<string>("../web/privacy.html", { query: "?raw", import: "default", eager: true }));

const kept = (what: string) => new RegExp(`<th scope="row">${what}[^<]*</th><td>(\\d+) days`).exec(policy!)?.[1];

describe("the privacy policy", () => {
  it("says how long Bucky keeps the steps of a bot's work", () => {
    expect(Number(kept("The steps of a bot’s work"))).toBe(TRANSCRIPT_TTL_MS / 86_400_000);
  });
});
