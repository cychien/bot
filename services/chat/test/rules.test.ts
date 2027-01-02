// The Desk's pure rules: where a turn goes, how it advances, when Sprites are rung, and the frames on the wire. Every expected value is written out by hand.
import { describe, expect, it } from "vitest";
import {
  type Project,
  RUNNING_TABS,
  type Session,
  type Tab,
  type Turn,
  advance,
  busy,
  doorbellUrl,
  hasSlot,
  isOrigin,
  keepSteps,
  limitedUntil,
  nextRing,
  plan,
  processOf,
  reach,
  resendOnHello,
} from "../src/model";
import { type Process, addWords, attachmentProblem, parseClientFrame, tabTitle, transcript, type TurnStep } from "../src/clientwire";
import { TEXT_LIMIT, type Step, WORKTREES_LIMIT, cut, parseBoxFrame, parseDeskFrame } from "../src/wire";
import { boxInput, commandTokens, handover, inlineSkills, skillInput, unattendedSkills } from "../src/skillCommands";
import { commandHighlights, commandSummary, composerCommands, groupedSuggestions, suggest } from "../web/src/commands";
import { activeLabel, activitySteps, activitySummary, parts, phrase, running, workSteps } from "../web/src/toolGroups";

const TPE = "Asia/Taipei";
const T0 = Date.UTC(2026, 11, 7, 1, 0);

const project: Project = { name: "brew-site", sprite: "brew-site", createdAt: 0, lastActivityAt: null, label: null, job: null, state: null, model: null, efforts: {}, harness: "claude", harnesses: ["claude"], paused: false, alone: false, aloneHours: null, unreachable: false, provider: "sprites", queued: false, waitingShare: null, avatar: null, avatarSeed: "k1", look: null };
const tab: Tab = { id: "t1", bot: "brew-site", title: "", main: false, current: null, createdAt: 0, lastActivityAt: 0, closedAt: null, automation: null, listed: false, seen: null };
const session = (id: string, tabId = "t1"): Session => ({ id, project: "brew-site", tab: tabId, createdAt: 0, lastTurnAt: 0, fresh: false, writer: "chat", writerEpoch: 0 });
const turn = (id: string, s: string, state: Turn["state"], queuedAt: number): Turn => ({
  id,
  origin: id,
  session: s,
  project: "brew-site",
  text: id,
  state,
  outcome: null,
  reply: null,
  usage: null,
  queuedAt,
  startedAt: null,
  finishedAt: null,
  steps: [],
});

describe("routing and delivery", () => {
  it("the tab's current session continues, else a new one starts in that tab", () => {
    const c = session("c");
    expect(plan(tab, c, () => "n", 5)).toEqual({ kind: "continue", session: c });
    expect(plan(tab, session("x", "t2"), () => "n", 5)).toEqual({ kind: "start", session: { id: "n", project: "brew-site", tab: "t1", createdAt: 5, lastTurnAt: 5, fresh: true, writer: "chat", writerEpoch: 0 } });
    expect(plan(tab, null, () => "n", 5)).toEqual({ kind: "start", session: { id: "n", project: "brew-site", tab: "t1", createdAt: 5, lastTurnAt: 5, fresh: true, writer: "chat", writerEpoch: 0 } });
  });

  it("a turn of another session starts only while fewer than 4 of the bot's sessions run", () => {
    expect(RUNNING_TABS).toBe(4);
    expect(hasSlot([], "e")).toBe(true);
    expect(hasSlot(["a", "b", "c"], "e")).toBe(true);
    expect(hasSlot(["a", "b", "c", "d"], "e")).toBe(false);
    expect(hasSlot(["a", "b", "c", "e"], "e")).toBe(true);
  });

  it("a tab is named by the start of its first message's first line", () => {
    expect(tabTitle("  fix the   login page\nmore details")).toBe("fix the login page");
    expect(tabTitle("a".repeat(40))).toBe("a".repeat(40));
    expect(tabTitle("write the release notes for the new pricing page today")).toBe("write the release notes for the new pri…");
    expect(tabTitle("")).toBe("");
  });

  it("reach: the limit first, then the link, then the doorbell no more than every 15 s", () => {
    expect(reach(true, null, 1000, 999)).toEqual({ kind: "limited", until: 1000 });
    expect(reach(true, null, 1000, 1000)).toEqual({ kind: "send" });
    expect(reach(false, null, null, 0)).toEqual({ kind: "ring", ringAgain: true });
    expect(reach(false, 0, null, 14_999)).toEqual({ kind: "ring", ringAgain: false });
    expect(reach(false, 0, null, 15_000)).toEqual({ kind: "ring", ringAgain: true });
    expect(reach(false, 0, null, 3_599_999, 3_600_000)).toEqual({ kind: "ring", ringAgain: false });
    expect(reach(false, 0, null, 3_600_000, 3_600_000)).toEqual({ kind: "ring", ringAgain: true });
  });

  it("nextRing: a ring nobody answers is followed by another for as long as work waits, one the box ignores less and less often", () => {
    const bot = { rangAt: 1_000, rings: 1, answered: 0, inLine: false, work: true, told: null } as const;
    expect(nextRing({ ...bot, rangAt: null, rings: 0 })).toEqual({ at: null, ring: true, tell: false });
    expect(nextRing(bot)).toEqual({ at: 16_000, ring: true, tell: false });
    expect(nextRing({ ...bot, rings: 3 })).toEqual({ at: 16_000, ring: true, tell: true });
    expect(nextRing({ ...bot, rings: 4, told: "unreachable" })).toEqual({ at: 61_000, ring: true, tell: false });
    expect(nextRing({ ...bot, rings: 400, answered: 2, told: "unreachable" })).toEqual({ at: 61_000, ring: true, tell: false });
    expect(nextRing({ ...bot, rings: 1, told: "unreachable" })).toEqual({ at: 16_000, ring: true, tell: false });

    expect(nextRing({ ...bot, rings: 2, answered: 2 })).toEqual({ at: 16_000, ring: true, tell: false });
    expect(nextRing({ ...bot, rings: 3, answered: 3 })).toEqual({ at: 16_000, ring: false, tell: true });
    const hours = [3, 4, 5, 6, 7, 8, 30].map((answered) => (nextRing({ ...bot, rings: answered, answered, told: "unreachable" })!.at! - 1_000) / 3_600_000);
    expect(hours).toEqual([1, 2, 4, 8, 16, 24, 24]);
    expect(nextRing({ ...bot, rings: 3, answered: 3, told: "unreachable" })).toEqual({ at: 3_601_000, ring: true, tell: false });

    expect(nextRing({ ...bot, rings: 9, answered: 3, inLine: true })).toEqual({ at: 61_000, ring: true, tell: false });
    expect(nextRing({ ...bot, rings: 0, told: "paused" })).toBeNull();
    expect(nextRing({ ...bot, rings: 3, work: false })).toEqual({ at: 16_000, ring: true, tell: false });
    expect(nextRing({ ...bot, rings: 3, answered: 3, work: false })).toBeNull();
    expect(nextRing({ ...bot, rings: 3, answered: 3, work: false, told: "unreachable" })).toBeNull();
  });

  it("advance only moves a turn forward, so a resent frame is a no-op", () => {
    const sent = turn("t", "s", "sent", 0);
    const accepted = advance(sent, { t: "accepted", seq: 1, turn: "t" });
    expect(accepted.state).toBe("accepted");
    const started = advance(accepted, { t: "started", seq: 2, turn: "t", session: "s", at: 7 });
    expect([started.state, started.startedAt]).toEqual(["started", 7]);
    expect(advance(started, { t: "accepted", seq: 1, turn: "t" })).toBe(started);
    const finished = advance(started, { t: "finished", seq: 3, turn: "t", outcome: { kind: "done" }, reply: "r", usage: null, at: 9 });
    expect([finished.state, finished.outcome, finished.reply, finished.finishedAt]).toEqual(["finished", { kind: "done" }, "r", 9]);
    expect(advance(finished, { t: "finished", seq: 4, turn: "t", outcome: { kind: "error", message: "x" }, reply: "", usage: null, at: 10 })).toBe(finished);
    expect(advance(turn("q", "s", "queued", 0), { t: "started", seq: 1, turn: "q", session: "s", at: 3 }).state).toBe("started");
  });

  it("on hello: each session's sent turn again, or its oldest queued one when nothing of it is on the wire", () => {
    const turns = [
      turn("a2", "a", "queued", 3),
      turn("a1", "a", "sent", 2),
      turn("b1", "b", "accepted", 1),
      turn("b2", "b", "queued", 4),
      turn("c1", "c", "finished", 0),
      turn("c2", "c", "queued", 5),
      turn("c3", "c", "queued", 6),
    ];
    expect(resendOnHello(turns).map((t) => t.id)).toEqual(["a1", "c2"]);
    expect(resendOnHello([])).toEqual([]);
  });

  it("busy means a turn the box holds", () => {
    expect(busy([turn("a", "s", "queued", 0), turn("b", "s", "finished", 0)])).toBe(false);
    for (const state of ["sent", "accepted", "started"] as const) expect(busy([turn("a", "s", state, 0)])).toBe(true);
  });

  it("the usage limit's end, or an hour out when unknown or already past", () => {
    expect(limitedUntil({ kind: "limited", until: 5000 }, 1000)).toBe(5000);
    expect(limitedUntil({ kind: "limited", until: 1000 }, 1000)).toBe(1000 + 3600_000);
    expect(limitedUntil({ kind: "limited", until: null }, 1000)).toBe(1000 + 3600_000);
    expect(limitedUntil({ kind: "done" }, 1000)).toBeNull();
  });

  it("a doorbell rings only https://http--<sprite>--default--<SPRITES_ORG>.sprites.app", () => {
    expect(doorbellUrl("brew-site", "bot-979")).toBe("https://http--brew-site--default--bot-979.sprites.app");
    expect(doorbellUrl("x", "0")).toBe("https://http--x--default--0.sprites.app");
    expect(doorbellUrl("p".repeat(39), "bot-979")).toBe(`https://http--${"p".repeat(39)}--default--bot-979.sprites.app`);
    for (const [sprite, org] of [
      ["brew-site", ""],
      ["brew-site", "ABC"],
      ["brew-site", "bot-"],
      ["brew--site", "bot-979"],
      ["brew-site", "bot--979"],
      ["brew-site--default--evil", "bot-979"],
      ["p".repeat(40), "bot-979"],
      ["brew-site", "abc.attacker.example"],
      ["brew-site", "abc/x"],
      ["", "abc"],
      ["-brew", "abc"],
      ["brew-", "abc"],
      ["Brew", "abc"],
      ["attacker.example/x", "abc"],
      ["user@attacker", "abc"],
    ] as const) {
      expect(doorbellUrl(sprite, org), `${sprite} ${org}`).toBeNull();
    }
  });

  it("a hello's URL counts only when it is exactly the Sprite's origin", () => {
    const origin = "https://http--brew-site--default--bot-979.sprites.app";
    for (const url of [origin, `${origin}/`, "https://HTTP--BREW-SITE--DEFAULT--BOT-979.sprites.app/", `${origin}:443`]) {
      expect(isOrigin(url, origin), url).toBe(true);
    }
    for (const url of [
      "https://brew-site-xyz.sprites.app",
      "https://http--brew-site--default--bot-9790.sprites.app",
      "https://brew--brew-site--default--bot-979.sprites.app",
      "https://attacker.example",
      "http://http--brew-site--default--bot-979.sprites.app",
      "wss://http--brew-site--default--bot-979.sprites.app",
      "https://http--brew-site--default--bot-979.sprites.app.attacker.example",
      "https://evil.http--brew-site--default--bot-979.sprites.app",
      "https://http--brew-site--default--bot-979.sprites.app:8443",
      "https://user:pw@http--brew-site--default--bot-979.sprites.app",
      "https://http--brew-site--default--bot-979.sprites.app/doorbell",
      "https://http--brew-site--default--bot-979.sprites.app/?to=x",
      "https://http--brew-site--default--bot-979.sprites.app/#x",
      "",
      "not a url",
    ]) {
      expect(isOrigin(url, origin), url).toBe(false);
    }
  });

  it("keeps a turn's newest 300 steps", () => {
    const step = (n: number) => ({ kind: "tool" as const, name: `T${n}`, summary: "" });
    const kept = keepSteps(Array.from({ length: 299 }, (_, i) => step(i)), [299, 300].map(step));
    expect(kept).toHaveLength(300);
    expect([kept[0], kept.at(-1)].map((s) => s!.kind === "tool" && s!.name)).toEqual(["T1", "T300"]);
  });

  it("does not repeat a clipped copy of a long reply in its process", () => {
    const reply = "長".repeat(TEXT_LIMIT + 50);
    const step = { kind: "text" as const, text: cut(reply, TEXT_LIMIT) };
    expect(processOf([step], reply)).toBeNull();
    expect(processOf([step], "Other " + reply)?.steps).toEqual([step]);
  });

  it("points at every answer the reply shows, and counts what it omits in the transcript", () => {
    const answer = "The checkout prices the cart, reserves stock and charges the card. ".repeat(12).trim();
    const long = "長".repeat(TEXT_LIMIT + 50);
    const reads = Array.from({ length: 101 }, (_, i) => ({ kind: "tool" as const, name: "Read", summary: `${i}.ts` }));
    const steps: Step[] = [{ kind: "text", text: "Reading." }, { kind: "text", text: answer }, { kind: "text", text: cut(long, TEXT_LIMIT) }, reads[0]!, { kind: "text", text: "Saved." }];
    const reply = `${answer}\n\n${long}\n\nSaved.`;
    const from = answer.length + 2;
    expect(processOf(steps, reply)!.steps).toEqual([
      { kind: "text", text: "Reading." },
      { kind: "said", from: 0, to: answer.length },
      { kind: "said", from, to: from + long.length },
      { kind: "tool", id: null, name: "Read", summary: "0.ts", failed: null },
      { kind: "said", from: reply.length - "Saved.".length, to: reply.length },
    ]);
    expect(processOf(steps, "Reading.")!.steps[0]).toEqual({ kind: "said", from: 0, to: 8 });
    const many = [...steps.slice(0, 3), ...reads, { kind: "text" as const, text: "Saved." }];
    const process = processOf(many, reply)!;
    expect([process.omitted, process.steps.length]).toEqual([5, 100]);
    expect(activitySteps(work(process, reply), transcript(many)).filter((s) => s.kind === "tool")).toHaveLength(101);
  });

  it("folds each result into its tool call, and points at the closing words the reply shows", () => {
    const steps: Step[] = [
      { kind: "text", text: "Checking the build." },
      { kind: "tool", id: "t1", name: "Bash", summary: "npm test", detail: "npm test" },
      { kind: "tool", id: "t2", name: "Read", summary: "a.ts", detail: "/w/a.ts" },
      { kind: "result", id: "t2", text: "1 const a = 1", failed: false },
      { kind: "result", id: "t1", text: "1 failed", failed: true },
      { kind: "text", text: "All done.\n" },
    ];
    expect(processOf(steps, "All done.")).toEqual({
      steps: [
        { kind: "text", text: "Checking the build." },
        { kind: "tool", id: "t1", name: "Bash", summary: "npm test", failed: true },
        { kind: "tool", id: "t2", name: "Read", summary: "a.ts", failed: false },
        { kind: "said", from: 0, to: 9 },
      ],
      omitted: 0,
    });
    expect(transcript(steps)[1]).toEqual({ kind: "tool", id: "t1", name: "Bash", summary: "npm test", failed: true, detail: "npm test", output: "1 failed" });
    expect(processOf([{ kind: "text", text: "ok" }], "ok")).toBeNull();
    const many = processOf(Array.from({ length: 130 }, (_, i) => ({ kind: "tool" as const, name: `T${i}`, summary: "" })), "done");
    expect([many!.omitted, many!.steps.length, many!.steps[0]]).toEqual([30, 100, { kind: "tool", id: null, name: "T30", summary: "", failed: null }]);
  });
});

const work = (process: Process, reply: string) => ({ ...process, steps: workSteps(process.steps, reply) });

describe("what came into the chat during a turn", () => {
  const card = (id: number) => ({ kind: "message" as const, id, during: true as const });
  const words = (text: string) => ({ kind: "text" as const, text });

  it("comes after the words that were being written then, and before the next ones", () => {
    const steps: TurnStep[] = [words("Before."), card(1), card(2)];
    addWords(steps, words("Here it is:"));
    expect(steps).toEqual([words("Before."), words("Here it is:"), { kind: "message", id: 1 }, { kind: "message", id: 2 }]);
    addWords(steps, words("Done."));
    expect(steps.at(-1)).toEqual(words("Done."));
  });

  it("stays in the process, and counts as no step", () => {
    const file = { key: "files/a/r.html", name: "r.html", mime: "text/html", size: 9 };
    const steps: TurnStep[] = [words("Here is the report."), { kind: "file", file }, { kind: "message", id: 7 }, words("Anything else?")];
    expect(processOf(steps, "Anything else?")!.steps).toEqual([words("Here is the report."), { kind: "file", file }, { kind: "message", id: 7 }, { kind: "said", from: 0, to: 14 }]);
    expect(workSteps(processOf(steps, "Anything else?")!.steps, "Anything else?")).toEqual([]);
    const reads = Array.from({ length: 100 }, () => ({ kind: "tool" as const, name: "Read", summary: "a.ts" }));
    expect(processOf([...steps, ...reads], "")!.omitted).toBe(2);
  });
});

describe("a process as the client reads it", () => {
  const tool = (name: string, summary = "", failed: boolean | null = false) => ({ kind: "tool" as const, id: null, name, summary, failed });

  it("summarizes the whole turn without showing commentary or command arguments", () => {
    const note = { kind: "text" as const, text: "Checking the build." };
    const steps = [tool("Grep"), tool("Read", "other.ts"), note, tool("Glob"), tool("Edit", "a.ts"), tool("MultiEdit", "b.ts"), tool("Bash", "npm test", true)];
    expect(activitySummary({ steps, omitted: 0 })).toEqual({ label: "Edited a.ts and b.ts", extra: "4 other actions", failed: 1 });
    expect(activitySummary({ steps: [note], omitted: 0 })).toEqual({ label: "1 progress update", failed: 0 });
    expect(activitySummary({ steps: [tool("Bash", "npm test")], omitted: 0 }).label).toBe("Ran 1 shell command");
    expect(activitySummary({ steps: [tool("Edit", "a.ts", true)], omitted: 0 })).toEqual({ label: "1 tool call", failed: 1 });
    expect(activitySummary({ steps: [tool("WebFetch", "example.org")], omitted: 0 }).label).toBe("Visited example.org");
  });

  it("keeps earlier failures visible and restores only the prefix, never the final reply", () => {
    const steps: Step[] = [
      { kind: "tool", name: "Bash", id: "first", summary: "npm test" },
      { kind: "result", id: "first", failed: true, text: "failed" },
      ...Array.from({ length: 100 }, () => ({ kind: "tool" as const, name: "Read", summary: "source.ts" })),
      { kind: "text", text: "Finished." },
    ];
    const process = work(processOf(steps, "Finished.")!, "Finished.");
    expect(activitySummary(process)).toEqual({ label: "101 steps", failed: 1 });
    const all = activitySteps(process, transcript(steps));
    expect(all).toHaveLength(101);
    expect(all[0]).toMatchObject({ name: "Bash", failed: true });
    expect(all.at(-1)).toMatchObject({ name: "Read" });
  });

  it("describes current activity with file names, keeping the command in details", () => {
    expect(activeLabel(tool("Read", "settings.ts"))).toBe("Reading settings.ts");
    expect(activeLabel(tool("Bash", "npm test"))).toBe("Running a command");
    expect(activeLabel(tool("WebSearch", "query"))).toBe("Searching the web");
    expect(activeLabel(tool("bucky.list_settings"))).toBe("Checking settings");
    expect(activeLabel(tool("chat.open_worktree"))).toBe("Opening a worktree");
    expect(phrase([tool("chat.open_worktree"), tool("Edit")])).toBe("Opened a worktree · Edited 1 file");
    expect(phrase([tool("chat.open_worktree"), tool("chat.open_worktree")])).toBe("Opened 2 worktrees");
    expect(phrase([tool("bucky.change_setting", "", true)])).toBe("Requested a settings change");
    expect(running([tool("Bash", "ls", null), { kind: "text", text: "Done" }])).toBeNull();
  });

  it("groups each run of tool calls between the bot's words", () => {
    expect(parts([{ kind: "text", text: "a" }, tool("Bash"), tool("Read"), { kind: "text", text: "b" }, tool("Edit")])).toEqual([
      { kind: "text", text: "a" },
      { kind: "tools", tools: [tool("Bash"), tool("Read")] },
      { kind: "text", text: "b" },
      { kind: "tools", tools: [tool("Edit")] },
    ]);
  });

  it("says what a group did the way Claude Code does", () => {
    expect(phrase([tool("Bash"), tool("Bash"), tool("Read"), tool("Edit"), tool("MultiEdit"), tool("Grep"), tool("Glob")])).toBe(
      "Ran 2 shell commands · Read 1 file · Edited 2 files · Searched for 2 patterns",
    );
    expect(phrase([tool("Skill", "seo-data"), tool("tools.run"), tool("tools.run"), tool("WebSearch")])).toBe("Used seo-data · Used tools.run 2 times · Searched the web");
    expect(phrase([tool("context compaction")])).toBe("Compacted the conversation");
    expect(activeLabel(tool("context compaction"))).toBe("Compacting the conversation");
    expect(phrase([tool("Write"), tool("Task"), tool("TodoWrite")])).toBe("Wrote 1 file · Ran 1 agent · Updated the task list");
    expect(phrase([tool("chat.ask_user"), tool("chat.notify_user"), tool("chat.notify_user")])).toBe("Asked you a question · Notified you 2 times");
  });

  it("names the call still running, and only while it has no result", () => {
    expect(running([tool("Bash", "ls"), tool("Read", "a.ts", null)])).toEqual(tool("Read", "a.ts", null));
    expect(running([tool("Read", "a.ts", null), tool("Bash", "ls")])).toBeNull();
  });
});

describe("slash commands in the composer", () => {
  const list = [
    { name: "seo-data", description: "The shared data layer of the SEO skills." },
    { name: "keyword-research", description: "Find keywords a site should target." },
    { name: "compact", description: "Summarize the conversation so far" },
    { name: "seo-page", description: "Produce one SEO page" },
  ];

  it("shows the first sentence and keeps the full description searchable", () => {
    const description = "記錄日常收支。也能查詢分類。";
    expect(commandSummary(description)).toBe("記錄日常收支。");
    expect(commandSummary("Build a feature")).toBe("Build a feature");
    expect(suggest([{ name: "ledger", description }], "/分類")).toEqual([{ name: "ledger", description }]);
  });

  it("merges skills and commands by name, dropping paused skills even with a stale box report", () => {
    const commands = composerCommands(list, {
      active: ["coding"], actions: [],
      skills: [{ name: "feature", group: "Coding", label: "Feature", hint: "Build a feature", ask: null }],
      skillDescriptions: { "seo-data": null, "seo-page": "Updated", reflect: "Save a workflow" },
    });
    expect(suggest(commands, "/")!.map(c => c.name)).toEqual(["compact", "feature", "keyword-research", "reflect", "seo-page"]);
    expect(suggest(commands, "/seo")).toEqual([{ name: "seo-page", description: "Updated" }]);
    expect(suggest(commands, "/feat")).toEqual([{ name: "feature", group: "Coding", description: "Build a feature" }]);
    expect(suggest(commands, "/coding")).toEqual(suggest(commands, "/feat"));
    expect(suggest(commands, "/refl")).toEqual([{ name: "reflect", description: "Save a workflow" }]);
  });

  it("keeps the owner’s command when an ability has the same name", () => {
    const commands = composerCommands([], {
      active: ["coding"], actions: [],
      skills: [{ name: "review", group: "Coding", label: "Review code", hint: "", ask: null }],
      skillDescriptions: { review: "Review my notes" },
    });
    expect(commands).toEqual([{ name: "review", description: "Review my notes" }]);
    expect(suggest(commands, "/coding")).toEqual([]);
  });

  it("offers names that start with what was typed, then names and descriptions that hold it", () => {
    expect(suggest(list, "/")!.map((c) => c.name)).toEqual(["compact", "keyword-research", "seo-data", "seo-page"]);
    expect(suggest(list, "/seo")!.map((c) => c.name)).toEqual(["seo-data", "seo-page"]);
    expect(suggest(list, "/site")!.map((c) => c.name)).toEqual(["keyword-research"]);
    expect(suggest(list, "/ar")!.map((c) => c.name)).toEqual(["keyword-research", "compact", "seo-data"]);
    expect(suggest(list, "/k")!.map((c) => c.name)).toEqual(["keyword-research"]);
    expect(suggest(list, "/data")!.map((c) => c.name)).toEqual(["seo-data"]);
  });

  it("groups matching skills in keyboard order, keeping the best match selected across groups", () => {
    const grouped = (text: string) => groupedSuggestions(list, text, ["seo-page", "keyword-research"]);
    const all = grouped("/")!;
    expect(all.options.map(c => c.name)).toEqual(["keyword-research", "seo-page", "compact", "seo-data"]);
    expect(all.preferred).toBe(0);
    const seo = grouped("/seo")!;
    expect(seo.options.map(c => c.name)).toEqual(["seo-page", "seo-data"]);
    expect(seo.options[seo.preferred]!.name).toBe("seo-data");
    expect(grouped("/data")?.options).toEqual([list[0]]);
    expect(grouped("/site")?.options).toEqual([list[1]]);
    expect(grouped("/unknown")).toBeNull();
  });

  it("offers skills at the end of a sentence, excluding paths, URLs and code", () => {
    expect(suggest(list, "/seo-data connect")).toBeNull();
    expect(suggest(list, "use /seo")).toEqual(suggest(list, "/seo"));
    for (const text of ["https://example.org/seo", "foo/seo", "/tmp/seo", "use `/seo", "```\n/seo"]) {
      expect(suggest(list, text)).toBeNull();
    }
    expect(suggest(list, "")).toBeNull();
  });

  it("highlights only complete, available commands in drafts while suggesting partial names", () => {
    const skills = new Set(["seo-data"]);
    const highlighted = (text: string) => commandHighlights(text, skills, list).map(t => t.name);
    expect(groupedSuggestions(list, "/seo")?.options).toHaveLength(2);
    for (const text of ["/", "/seo", "/seo-dataX", "/unknown", "請 /seo", "請 /compact"]) {
      expect(highlighted(text)).toEqual([]);
    }
    expect(highlighted("/seo-data")).toEqual(["seo-data"]);
    expect(highlighted("/compact 再 /seo-data")).toEqual(["compact", "seo-data"]);
  });

  it("finds the skill being edited without consuming the surrounding words", () => {
    const skills = inlineSkills({ active: [], actions: [], skills: [], skillDescriptions: { "seo-data": "Data", "seo-page": null } });
    const text = "先 /seo 再整理";
    const menu = groupedSuggestions(list, text, [], 6, skills)!;
    expect(menu.token).toEqual({ name: "seo", query: "seo", start: 2, end: 6 });
    expect(menu.options.map(c => c.name)).toEqual(["seo-data"]);
    expect(groupedSuggestions(list, text, [], 7, skills)).toBeNull();
    expect(groupedSuggestions(list, "先 /compact", [], 10, skills)).toBeNull();
    expect(skillInput("先 /seo-data 再整理", skills)).toBe("/seo-data 先 再整理");
    expect(skillInput("先整理，/seo-data", skills)).toBe("/seo-data 先整理，");
    for (const literal of ["請用 /seo-page", "see `/seo-data`", "/tmp/seo-data", "https://site/seo-data", "請用 /unknown"]) {
      expect(skillInput(literal, skills)).toBe(literal);
    }
  });

  it("puts who finishes the work before the skill a message calls, and leaves every other message as it was", () => {
    const skill = (name: string, unattended?: true) => ({ name, group: "Coding", label: name, hint: "", ask: null, ...(unattended && { unattended }) });
    const offers = { active: [], actions: [], skills: [skill("feature"), skill("auto", true)], skillDescriptions: { brief: "How to write a brief" } };
    for (const [text, input, on] of [
      ["/auto /feature add a page", "/auto /feature add a page", true],
      ["/feature add a page，/auto", "/auto /feature add a page，", true],
      ["add a page /feature /auto", "/auto /feature add a page", true],
      ["write one /brief /auto", "/auto /brief write one", true],
      ["/compact /auto", "/auto /compact", true],
      ["ask me again /auto OFF", "/auto off ask me again", false],
      ["/auto off", "/auto off", false],
      ["/auto\noff the shelf parts", "/auto off the shelf parts", true],
      ["/feature add a page", "/feature add a page", null],
      ["use `/auto` or src/auto", "use `/auto` or src/auto", null],
    ] as const) {
      expect([text, boxInput(text, offers), handover(text, unattendedSkills(offers))?.on ?? null]).toEqual([text, input, on]);
    }
    expect(unattendedSkills({ ...offers, skillDescriptions: { auto: "Cars" } }).size).toBe(0);
    expect(unattendedSkills({ ...offers, skillDescriptions: { auto: null } }).size).toBe(0);
  });

  it("finds commands at the start, middle and end without highlighting paths or code", () => {
    const text = "/compact check a/b /seo-page and `/literal` then /seo-data";
    expect([...commandTokens(text)].map(t => text.slice(t.start, t.end))).toEqual(["/compact", "/seo-page", "/seo-data"]);
  });
});

const KEY = "att/brew-site/0b7d2c1e-6a49-4c8e-9a51-3f0e8d6b2a10/a b.png";

describe("attachment limits, checked before any upload", () => {
  const MB = 1024 * 1024;
  const files = (n: number, size = 1) => Array.from({ length: n }, (_, i) => ({ name: `f${i}.txt`, size }));
  it("limits one file and the whole message to 1 GB and ten files", () => {
    expect(attachmentProblem([{ name: "a.mov", size: 25 * MB }])).toBeNull();
    expect(attachmentProblem([{ name: "a.mov", size: 25 * MB + 1 }])).toBeNull();
    expect(attachmentProblem(files(1, 1024 * MB))).toBeNull();
    expect(attachmentProblem(files(1, 1024 * MB + 1))).toBe("f0.txt is over 1 GB.");
    expect(attachmentProblem(files(2, 512 * MB))).toBeNull();
    expect(attachmentProblem(files(2, 512 * MB + 1))).toBe("A message holds up to 1 GB of files.");
    expect(attachmentProblem(files(10))).toBeNull();
    expect(attachmentProblem(files(11))).toBe("A message holds at most 10 files.");
    expect(attachmentProblem([])).toBeNull();
  });
  it("applies the same total to a send frame while large files stay out of the box's eager attachments", () => {
    const ref = { key: KEY, name: "a b.png", mime: "image/png", size: 512 * MB };
    const send = (size: number) => parseClientFrame(JSON.stringify({
      t: "send", clientId: "k", bot: "brew-site", text: "", attachments: [ref, { ...ref, size }],
    }));
    expect(send(ref.size)).toMatchObject({ attachments: [ref, ref] });
    expect(send(ref.size + 1)).toBeNull();
  });
});

describe("wire", () => {
  it("the Desk's frames parse to themselves; anything else is null", () => {
    const frames = [
      { t: "turn", turn: "tg:1:2", session: { id: "s", fresh: true }, text: "hi" },
      { t: "turn", turn: "c:1", session: { id: "s", fresh: false }, text: "", attachments: [{ key: KEY, name: "a b.png", mime: "image/png", size: 3 }] },
      { t: "stop", session: "s" },
      { t: "ack", seq: 3 },
      { t: "welcome", limitedUntil: null },
      { t: "welcome", limitedUntil: 5 },
      { t: "land" },
      { t: "land-stop" },
    ];
    for (const f of frames) expect(parseDeskFrame(JSON.stringify(f))).toEqual(f);
    const turn = (attachments: unknown) => JSON.stringify({ t: "turn", turn: "c:1", session: { id: "s", fresh: true }, text: "x", attachments });
    const ref = { key: KEY, name: "a.png", mime: "image/png", size: 3 };
    for (const bad of [
      turn(null),
      turn([{ ...ref, key: "att/brew-site/x/a.png" }]),
      turn([{ ...ref, key: "other/brew-site/0b7d2c1e-6a49-4c8e-9a51-3f0e8d6b2a10/a.png" }]),
      turn([{ ...ref, size: 25 * 1024 * 1024 + 1 }]),
      turn([{ ...ref, name: "" }]),
      turn(Array.from({ length: 11 }, () => ref)),
    ]) {
      expect(parseDeskFrame(bad), bad).toBeNull();
    }
    for (const bad of ["", "nope", "[]", '{"t":"turn","turn":"","session":{"id":"s","fresh":true},"text":"x"}', '{"t":"ack","seq":-1}', '{"t":"ack","seq":1.5}', '{"t":"stop"}', '{"t":"other"}']) {
      expect(parseDeskFrame(bad)).toBeNull();
    }
  });

  it("a turn's handoff parses whole, and a malformed one refuses the turn; a box's reseed names its turn", () => {
    const handoff = { kind: "delta", messages: [{ role: "owner", text: "hi", at: 1, via: null }, { role: "bot", text: "hello", at: 2, via: "codex" }], omitted: 3 };
    const turn = { t: "turn", turn: "c:1", session: { id: "s", fresh: false, harness: "codex" }, text: "x", handoff };
    expect(parseDeskFrame(JSON.stringify(turn))).toEqual(turn);
    for (const bad of [{ ...handoff, kind: "all" }, { ...handoff, omitted: -1 }, { ...handoff, messages: [{ role: "system", text: "x", at: 1, via: null }] }, { ...handoff, messages: [{ role: "bot", text: "x", at: 1, via: "gemini" }] }]) {
      expect(parseDeskFrame(JSON.stringify({ ...turn, handoff: bad }))).toBeNull();
    }
    expect(parseBoxFrame('{"t":"reseed","turn":"c:1"}')).toEqual({ t: "reseed", turn: "c:1" });
    expect(parseBoxFrame('{"t":"reseed"}')).toBeNull();
    expect(parseBoxFrame('{"t":"rested"}')).toEqual({ t: "rested" });
    expect(parseBoxFrame('{"t":"rested","restartable":true}')).toEqual({ t: "rested", restartable: true });
    expect(parseBoxFrame('{"t":"rested","restartable":"yes"}')).toEqual({ t: "rested" });
    expect(parseBoxFrame('{"t":"rested","files":["a.md",1]}')).toEqual({ t: "rested", files: ["a.md"] });
  });

  it("a box's worktrees parse whole, or not at all, and only a preview anyone can open is one", () => {
    const one = { id: "0a1b2c3d4e5f", repo: "shop", name: "fix-red", branch: "fix/red", session: "s", usedAt: 5, changes: 2, preview: { url: "https://draft-1.sprites.app/pricing", at: 1, until: 2 } };
    const list = (...of: unknown[]) => parseBoxFrame(JSON.stringify({ t: "worktrees", list: of }));
    const loose = { ...one, branch: null, preview: null };
    expect(list(one, { ...loose, commits: 3 })).toEqual({ t: "worktrees", list: [one, loose] });
    expect(parseBoxFrame(JSON.stringify({ t: "worktrees", list: [], removal: one.id }))).toEqual({ t: "worktrees", list: [], removal: one.id });
    for (const bad of [{ id: "" }, { repo: "" }, { name: 3 }, { branch: "" }, { session: null }, { usedAt: "5" }, { changes: -1 }, { preview: {} }, { preview: { ...one.preview, url: "javascript:alert(1)" } }, { preview: { ...one.preview, url: "http://x.example/" } }, { preview: { ...one.preview, until: null } }]) {
      expect(list(one, { ...one, ...bad }), JSON.stringify(bad)).toBeNull();
    }
    expect(parseBoxFrame('{"t":"worktrees"}')).toBeNull();
    expect(list(...Array.from({ length: WORKTREES_LIMIT + 1 }, () => one))).toMatchObject({ list: { length: WORKTREES_LIMIT } });
    expect(parseDeskFrame('{"t":"worktree-remove","id":"a"}')).toEqual({ t: "worktree-remove", id: "a" });
    expect(parseDeskFrame('{"t":"worktree-remove"}')).toBeNull();
    expect(parseClientFrame('{"t":"worktree-remove","bot":"b","id":"a","x":1}')).toEqual({ t: "worktree-remove", bot: "b", id: "a" });
    for (const bad of ['{"t":"worktree-remove","bot":"b"}', '{"t":"worktree-remove","id":"a"}']) expect(parseClientFrame(bad)).toBeNull();
  });

  it("keeps setup retries distinct from requests to resume a particular turn", () => {
    const retry = { t: "retry", bot: "b" };
    expect(parseClientFrame(JSON.stringify(retry))).toEqual(retry);
    expect(parseClientFrame(JSON.stringify({ ...retry, turn: "c:1" }))).toEqual({ ...retry, turn: "c:1" });
    for (const turn of [null, "", 1, {}, "a".repeat(201)]) expect(parseClientFrame(JSON.stringify({ ...retry, turn }))).toBeNull();
  });

  it("a box's stalled turns parse whole, or not at all", () => {
    for (const turns of [{}, { "c:1": "unreachable", "c:2": "busy" }]) expect(parseBoxFrame(JSON.stringify({ t: "stalled", turns }))).toEqual({ t: "stalled", turns });
    for (const turns of [undefined, null, [], { "c:1": "asleep" }, { "": "busy" }]) expect(parseBoxFrame(JSON.stringify({ t: "stalled", turns })), String(turns)).toBeNull();
  });

  it("a welcome's open turns and a box's forgotten answer parse, a lost interrupt keeps its reason, and junk is dropped or null", () => {
    expect(parseDeskFrame(JSON.stringify({ t: "welcome", limitedUntil: null, open: ["c:1", 7, "c:2"] }))).toEqual({ t: "welcome", limitedUntil: null, open: ["c:1", "c:2"] });
    expect(parseDeskFrame(JSON.stringify({ t: "welcome", limitedUntil: 5 }))).toEqual({ t: "welcome", limitedUntil: 5 });
    expect(parseBoxFrame('{"t":"forgotten","turns":["c:1","c:2"]}')).toEqual({ t: "forgotten", turns: ["c:1", "c:2"] });
    expect(parseBoxFrame('{"t":"forgotten","turns":["c:1",2]}')).toBeNull();
    expect(parseBoxFrame(JSON.stringify({ t: "forgotten", turns: Array.from({ length: 501 }, (_, i) => `c:${i}`) }))).toBeNull();
    const finished = (outcome: unknown) => parseBoxFrame(JSON.stringify({ t: "finished", seq: 1, turn: "c:1", outcome, reply: "", usage: null, at: 1 }));
    expect(finished({ kind: "interrupted", lost: true })).toMatchObject({ outcome: { kind: "interrupted", lost: true } });
    expect(finished({ kind: "interrupted", lost: "yes" })).toMatchObject({ outcome: { kind: "interrupted" } });
  });

  it("a terminal's frames parse both ways, and a bad ticket, size, role, or a page over 100 messages is null", () => {
    const ticket = "tt_abcdefghijklmnopqrstuv";
    const desk = [
      { t: "attach", session: { id: "s", fresh: false, harness: "codex" }, ticket, writerEpoch: 2, cols: 120, rows: 40 },
      { t: "attach", session: { id: "s", fresh: false }, ticket, writerEpoch: 2, cols: 120, rows: 40, choice: { model: "sonnet", effort: "high" } },
      { t: "detach", session: "s", writerEpoch: 2 },
      { t: "resend", session: "s", writerEpoch: 2, after: null },
      { t: "resend", session: "s", writerEpoch: 2, after: "n7" },
    ];
    for (const f of desk) expect(parseDeskFrame(JSON.stringify(f))).toEqual(f);
    for (const bad of [{ ...desk[0], ticket: "tt_short" }, { ...desk[0], cols: 0 }, { ...desk[0], rows: 1001 }, { ...desk[1], choice: { model: 7, effort: null } }, { ...desk[2], writerEpoch: -1 }]) {
      expect(parseDeskFrame(JSON.stringify(bad))).toBeNull();
    }
    const page = { t: "backfill", seq: 4, session: "s", harness: "claude", writerEpoch: 2, after: null, cursor: "n2", more: true, messages: [{ id: "n1", role: "owner", text: "hi", at: 1 }, { id: "n2", role: "bot", text: "hello", at: 2 }] };
    expect(parseBoxFrame(JSON.stringify(page))).toEqual(page);
    expect(parseBoxFrame(JSON.stringify({ t: "view", session: "s", writerEpoch: 2, view: "chat", reason: "busy" }))).toEqual({ t: "view", session: "s", writerEpoch: 2, view: "chat", reason: "busy" });
    expect(parseBoxFrame(JSON.stringify({ t: "switched", session: "s", writerEpoch: 2, model: "Sonnet 5.5" }))).toEqual({ t: "switched", session: "s", writerEpoch: 2, model: "Sonnet 5.5" });
    for (const model of ["", " ", 7, "x".repeat(201)]) expect(parseBoxFrame(JSON.stringify({ t: "switched", session: "s", writerEpoch: 2, model }))).toBeNull();
    const many = Array.from({ length: 101 }, (_, i) => ({ id: `n${i}`, role: "bot", text: "x", at: 1 }));
    for (const bad of [{ ...page, harness: "gemini" }, { ...page, messages: [{ id: "n1", role: "system", text: "x", at: 1 }] }, { ...page, messages: many }, { ...page, more: "no" }]) {
      expect(parseBoxFrame(JSON.stringify(bad))).toBeNull();
    }
    expect(parseBoxFrame(JSON.stringify({ t: "hello", v: 1, project: "p", sprite: "p", url: "u", hot: [], repos: [], caps: ["config", "terminal", "other"] }))).toMatchObject({ caps: ["config", "terminal"] });
  });

  it("a box's frames parse, steps and replies are cut to their limits, and malformed ones are null", () => {
    const hello = { t: "hello", v: 1, project: "p", sprite: "s", url: "https://u", hot: ["a"], repos: ["cychien/blog"] };
    expect(parseBoxFrame(JSON.stringify(hello))).toEqual(hello);
    expect(parseBoxFrame(JSON.stringify({ ...hello, hot: [1] }))).toBeNull();
    const { repos: _, ...older } = hello;
    expect(parseBoxFrame(JSON.stringify(older))).toEqual({ ...hello, repos: [] });
    expect(parseBoxFrame(JSON.stringify({ ...hello, repos: ["Cychien/Blog", "cychien/blog"] }))).toEqual({ ...hello, repos: ["cychien/blog"] });
    for (const repos of [["blog"], ["a/b/c"], [3], "cychien/blog", Array.from({ length: 51 }, (_, i) => `o/r${i}`)]) {
      expect(parseBoxFrame(JSON.stringify({ ...hello, repos }))).toBeNull();
    }
    const own = { t: "started", seq: 3, turn: "own:1", session: "s-1", at: 5, own: true };
    expect(parseBoxFrame(JSON.stringify(own))).toEqual(own);
    expect(parseBoxFrame(JSON.stringify({ ...own, own: "yes" }))).toEqual({ t: "started", seq: 3, turn: "own:1", session: "s-1", at: 5 });
    const landed = { t: "landed", seq: 4, id: "e1", pr: "cychien/blog#12", text: "PR #12: fixed and pushed." };
    expect(parseBoxFrame(JSON.stringify(landed))).toEqual(landed);
    expect((parseBoxFrame(JSON.stringify({ ...landed, text: "y".repeat(5000) })) as { text: string }).text).toHaveLength(4096);
    expect(parseBoxFrame(JSON.stringify({ ...landed, session: "s-1" }))).toEqual({ ...landed, session: "s-1" });
    for (const bad of [{ pr: "blog#12" }, { pr: "a/b#0" }, { pr: "a/b#1; rm -rf /" }, { text: "" }, { id: "" }, { seq: -1 }, { session: "" }, { session: 7 }]) {
      expect(parseBoxFrame(JSON.stringify({ ...landed, ...bad }))).toBeNull();
    }
    const long = "x".repeat(5000);
    const progress = parseBoxFrame(JSON.stringify({ t: "progress", turn: "t", steps: [{ kind: "text", text: long }, { kind: "tool", name: "Bash", summary: "y".repeat(300) }] }));
    expect(progress).toEqual({ t: "progress", turn: "t", steps: [{ kind: "text", text: "x".repeat(4095) + "…" }, { kind: "tool", name: "Bash", summary: "y".repeat(199) + "…" }] });
    expect(parseBoxFrame(JSON.stringify({ t: "progress", turn: "t", steps: [{ kind: "image" }] }))).toBeNull();
    const usage = { apiEquivalentUsd: 0.1, inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheCreationTokens: 4, durationMs: 5 };
    const finished = { t: "finished", seq: 2, turn: "t", outcome: { kind: "limited", until: null }, reply: "r", usage, at: 9 };
    expect(parseBoxFrame(JSON.stringify(finished))).toEqual(finished);
    expect(parseBoxFrame(JSON.stringify({ ...finished, usage: { ...usage, durationMs: "5" } }))).toBeNull();
    expect(parseBoxFrame(JSON.stringify({ ...finished, outcome: { kind: "error" } }))).toBeNull();
    expect((parseBoxFrame(JSON.stringify({ ...finished, reply: "z".repeat(70_000) })) as { reply: string }).reply).toHaveLength(70_000);
    expect(parseBoxFrame(JSON.stringify({ t: "started", seq: 1, turn: "t", session: "s", at: 1 }))).toEqual({ t: "started", seq: 1, turn: "t", session: "s", at: 1 });
    expect(parseBoxFrame(JSON.stringify({ t: "accepted", seq: 1 }))).toBeNull();
    expect(parseBoxFrame('{"t":"leaving"}')).toEqual({ t: "leaving" });
  });
});
