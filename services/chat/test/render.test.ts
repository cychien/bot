// The lines the Desk writes into a bot's chat itself, each written out by hand.
import { describe, expect, it } from "vitest";
import { askedLine, clock, dollars, limitedLine } from "../src/render";

const TPE = "Asia/Taipei";

describe("the Desk's own lines", () => {
  it("dollars keep four places under a cent, and a clock reads in the Desk's zone", () => {
    expect([dollars(0), dollars(0.005), dollars(0.42), dollars(12)]).toEqual(["$0.00", "$0.0050", "$0.42", "$12.00"]);
    expect(clock(Date.UTC(2026, 11, 7, 1, 5), TPE)).toBe("Dec 7 09:05");
  });

  it("an approval the gateway holds, as a line with where to decide it", () => {
    expect(askedLine({ kind: "ticket", ticket: "t_1", machine: "brew-site", session: null, operation: "dfs.kw", priceUsd: 0.005, detail: "", approveUrl: "https://gw/t" })).toBe(
      "Needs your OK: dfs.kw · $0.0050\nfrom brew-site. Decide it at https://gw/t",
    );
    const grant = (capUsd: number, commands: number) => askedLine({ kind: "grant", grant: "g_1", machine: "seo", session: null, label: "Deploy", capUsd, commands, approveUrl: "u" });
    expect([grant(5, 0), grant(0, 1), grant(0, 2), grant(2.5, 1)]).toEqual([
      "Needs your OK: a run budget, Deploy · up to $5.00\nfrom seo. Decide it at u",
      "Needs your OK: a run budget, Deploy · 1 command\nfrom seo. Decide it at u",
      "Needs your OK: a run budget, Deploy · 2 commands\nfrom seo. Decide it at u",
      "Needs your OK: a run budget, Deploy · up to $2.50 and 1 command\nfrom seo. Decide it at u",
    ]);
  });

  it("the usage limit's line names when it ends", () => {
    expect(limitedLine(Date.UTC(2026, 11, 7, 3, 0), TPE)).toBe("The usage limit lasts until Dec 7 11:00, and the work goes on then.");
  });
});
