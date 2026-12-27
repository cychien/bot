// The lines the Desk writes into a bot's chat itself, each written out by hand.
import { describe, expect, it } from "vitest";
import { approvalAsked, clock, dollars, hoursUsedLine, limitedLine } from "../src/render";

const TPE = "Asia/Taipei";

describe("the Desk's own lines", () => {
  it("dollars keep four places under a cent, and a clock reads in the Desk's zone", () => {
    expect([dollars(0), dollars(0.005), dollars(0.42), dollars(12)]).toEqual(["$0.00", "$0.0050", "$0.42", "$12.00"]);
    expect(clock(Date.UTC(2026, 11, 7, 1, 5), TPE)).toBe("Dec 7 09:05");
  });

  it("an approval the gateway holds, as what its card shows", () => {
    expect(approvalAsked({ kind: "ticket", ticket: "t_1", machine: "brew-site", session: null, operation: "dfs.kw", priceUsd: 0.005, detail: "2 keywords", approveUrl: "https://gw/t" })).toEqual({
      title: "dfs.kw · $0.0050", detail: "2 keywords", machine: "brew-site", url: "https://gw/t",
    });
    const grant = (capUsd: number, commands: number) => approvalAsked({ kind: "grant", grant: "g_1", machine: "seo", session: null, label: "Deploy", capUsd, commands, approveUrl: "u" });
    expect(grant(5, 0)).toEqual({ title: "Run budget · up to $5.00", detail: "Deploy", machine: "seo", url: "u" });
    expect([grant(0, 1), grant(0, 2), grant(2.5, 1)].map((asked) => asked.title)).toEqual(["Run budget · 1 command", "Run budget · 2 commands", "Run budget · up to $2.50 and 1 command"]);
  });

  it("the compute hours' lines say what happens once they are used up, and what an extra one costs", () => {
    const resetsAt = Date.UTC(2027, 0, 9, 20);
    const line = (kind: "most" | "extra", extra: { hourUsd: number; limitUsd: number } | null) => hoursUsedLine({ kind, includedHours: 80, extra, resetsAt }, TPE);
    expect(line("most", null)).toBe("Your bots used 80% of this month’s 80 compute hours. Once they are used up, your bots pause until they reset on Jan 10.");
    expect(line("most", { hourUsd: 0.2, limitUsd: 20 })).toBe("Your bots used 80% of this month’s 80 compute hours. Each hour after them costs $0.20, up to your limit of $20 this month.");
    expect(line("extra", { hourUsd: 0.2, limitUsd: 1.25 })).toBe("This month’s 80 compute hours are used up. Each hour until they reset on Jan 10 costs $0.20, up to your limit of $1.25 this month.");
  });

  it("the usage limit's line names when it ends", () => {
    expect(limitedLine(Date.UTC(2026, 11, 7, 3, 0), TPE)).toBe("The usage limit lasts until Dec 7 11:00, and the work goes on then.");
  });
});
