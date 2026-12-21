import { describe, expect, it } from "vitest";
import { abilityViews } from "../src/abilities";
import { abilityDetail, connectionReturn, returningAbility, settingsSteps } from "../web/src/abilitySettings";

describe("Coding settings", () => {
  const installed = new Map([["coding", { version: "4.2.0" }]]);

  it("keeps connection and review controls available without showing machine setup or repository checks", () => {
    const [before] = abilityViews(installed, []);
    expect(abilityDetail(before!)).toBe("Connect GitHub");
    expect(settingsSteps(before!).map((step) => step.id)).toEqual(["github", "review"]);

    const [connected] = abilityViews(installed, ["github"], new Map(), ["github"]);
    expect(connected!.setup!.ready).toBe(false);
    expect(abilityDetail(connected!)).toBe(connected!.summary);
    expect(settingsSteps(connected!).map((step) => step.id)).toEqual(["github", "review"]);
  });

  it("resumes the repository picker with an unsaved preference after installation", () => {
    const resume = { ability: "coding", picker: "github", draft: { review: "all" } };
    const saved = connectionReturn("garden", "github", resume);
    const query = new URLSearchParams("section=connections&github=77");
    expect(returningAbility("garden", query, saved)).toEqual(resume);
    expect(returningAbility("garden", query, null)).toBeNull();
    expect(returningAbility("garden", new URLSearchParams("section=connections&google=77"), saved)).toBeNull();
    expect(returningAbility("garden", new URLSearchParams("section=connections"), saved)).toBeNull();
    expect(returningAbility("other", query, saved)).toBeNull();
  });

  it("returns to settings directly after owner sign-in and leaves unrelated links alone", () => {
    const resume = { ability: "coding", picker: null, draft: {} };
    const saved = connectionReturn("garden", null, resume);
    const query = new URLSearchParams("section=connections");
    expect(returningAbility("garden", query, saved)).toEqual(resume);
    expect(returningAbility("garden", new URLSearchParams("section=connections&review=api"), saved)).toBeNull();
    expect(returningAbility("garden", new URLSearchParams("section=connections&github=77"), saved)).toBeNull();
    expect(returningAbility("garden", new URLSearchParams("section=skills"), saved)).toBeNull();
    expect(returningAbility("garden", query, JSON.stringify({ bot: "garden", provider: null, expires: 1, resume }))).toBeNull();
    expect(returningAbility("garden", query, "{")).toBeNull();
  });
});
