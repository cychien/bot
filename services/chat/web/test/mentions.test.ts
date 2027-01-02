import { createElement, createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type BotMention, type BotView, type MessageView, MENTION_LIMIT, parseClientFrame } from "../../src/clientwire";
import { MessageInput, OwnerText } from "../src/CommandText";
import { MentionBots, TurnMentions } from "../src/Mention";
import RichText from "../src/RichText";
import { TaskResult } from "../src/TaskResult";
import { botSuggestions, moveMentions } from "../src/mentions";

const scout = { id: "scout", name: "Scout Lee", avatarSeed: "unique", specialty: "搜尋分析" } as BotView;
const other = { ...scout, id: "other", specialty: "Writing" };
const mention = { bot: scout.id, seed: scout.avatarSeed, name: scout.name, start: 0 };
const input = "@Scout Lee 查流量";
const menu = (text: string, tags: BotMention[] = []) => botSuggestions([scout, other], text, text.length, tags);
const send = (mentions: unknown) => parseClientFrame(JSON.stringify({ t: "send", bot: "lead", text: input, clientId: "one", mentions }));

describe("explicit bot mentions", () => {
  it("renders the selected avatar and name in both composer and chat while keeping the original textarea text", () => {
    const bot = { ...scout, avatar: "/scout.png" };
    const skills = new Set<string>();
    const render = (value: BotView, editing = false) => renderToStaticMarkup(createElement(
      MentionBots.Provider, { value: [other, value] },
      editing ? createElement(MessageInput, { area: createRef<HTMLTextAreaElement>(), available: [], value: input, skills, mentions: [mention] })
        : createElement(OwnerText, { text: input, skills, mentions: [mention] }),
    ));
    for (const html of [render(bot), render(bot, true)]) {
      expect(html).toContain('src="/scout.png"');
      expect(html).toContain("Scout Lee");
      expect(html).not.toContain('class="command');
    }
    expect(render(bot, true)).toContain(input + "</textarea>");
    const redrawn = render({ ...scout, avatar: null, look: "gem-1" });
    expect(redrawn).toContain("gem-sparkle");
    const recreated = render({ ...bot, avatarSeed: "different" });
    expect(recreated).not.toContain("scout.png");
    expect(recreated).toContain("data-stone");
    expect(renderToStaticMarkup(createElement(OwnerText, { text: input, skills }))).toBe(input);
  });

  it("finds names, stable IDs and specialties mid-message, including Chinese and names with spaces", () => {
    expect(botSuggestions([scout], "請@分析流量", 2, [])?.token).toEqual({ name: "", start: 1, end: 2 });
    expect(menu("請@搜")?.options.map(o => o.bot)).toEqual([scout]);
    expect(menu("請 @other")?.options.map(o => o.bot)).toEqual([other]);
    expect(menu("Hello @SC")?.options.map(o => o.name)).toEqual(["Scout Lee", "Scout Lee"]);
    expect(botSuggestions([scout], "問 @sc 結果", 5, [])?.token).toEqual({ name: "sc", start: 2, end: 5 });
  });

  it("ignores addresses, code and existing selections, and bounds fan-out", () => {
    for (const text of ["mail@sc", "https://a/@sc", "\x60@sc", "~~~\n@sc", " @sc "]) expect(menu(text)).toBeNull();
    expect(menu(input + " @", [mention])?.options.map(o => o.bot)).toEqual([other]);
    expect(menu(" @", Array(MENTION_LIMIT).fill(mention))).toBeNull();
  });

  it("follows edits outside the selected text but never revives or moves a changed name", () => {
    const before = "📎 " + input;
    const shifted = moveMentions(input, before, [mention]);
    expect(shifted).toEqual([{ ...mention, start: 3 }]);
    expect(moveMentions(before, input, shifted)).toEqual([mention]);
    expect(moveMentions(input, input + " @Scout Lee", [mention])).toEqual([mention]);
    for (const text of ["@Scout Li", "abc" + input, "@Scout Lee2", "\x60" + input + "\x60", "@Scout", ""]) {
      expect(moveMentions(input, text, [mention])).toEqual([]);
    }
  });

  it("validates the exact text, order, bounds and uniqueness on the wire", () => {
    expect(send([mention])).toMatchObject({ mentions: [mention] });
    expect(send(undefined)).not.toHaveProperty("mentions");
    for (const invalid of [null, [null], [{}], [mention, mention], [{ ...mention, start: -1 }], [{ ...mention, seed: "" }], [{ ...mention, name: "Other" }]]) {
      expect(send(invalid)).toBeNull();
    }
  });
});

describe("bot names in a reply", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  const bot = { ...scout, avatar: "/scout.png" };
  const render = (children: string, bots = [bot], tags?: BotMention[], growing = false, card = false) =>
    renderToStaticMarkup(createElement(MentionBots.Provider, { value: bots },
      createElement(TurnMentions.Provider, { value: tags }, createElement(RichText, { children, growing, card })),
    ));

  it("shows a face in running and saved replies, including emphasis, repeated mentions and Chinese text", () => {
    const short = { ...bot, name: "Scout", id: "short", avatar: "/short.png" };
    for (const growing of [true, false]) {
      const html = render("問 **@Scout Lee** 和 @Scout，@Scout Lee目前空閒。", [short, bot], undefined, growing);
      expect(html.match(/<img /g)).toHaveLength(3);
      expect(html.match(/src="\/scout.png"/g)).toHaveLength(2);
      expect(html).toContain('src="/short.png"');
      expect(html).toContain("<strong>");
      expect(html.includes("data-word")).toBe(growing);
    }
  });

  it("prefers the selected identity, and leaves ambiguous names alone", () => {
    const both = [bot, { ...other, avatar: "/other.png" }];
    expect(render(input, both)).toContain(input);
    expect(render(input, both, [mention])).toContain('src="/scout.png"');
    expect(render(input, both, [mention, { ...mention, bot: other.id }])).toContain(input);
    const old = render(input, [{ ...bot, name: "New", avatarSeed: "another" }], [mention]);
    expect(old).toContain("data-stone");
    expect(old).not.toContain("scout.png");
  });

  it("leaves addresses, links, code, other names and card contents untouched", () => {
    vi.stubGlobal("location", { origin: "https://bucky.example" });
    const bots = [{ ...bot, name: "Abc" }];
    const text = "test@Abc.com @Abc.dev @Abcd @Unknown https://example.org/@Abc [@Abc](#abc) \x60@Abc\x60\n\n\x60\x60\x60js\n@Abc\n\x60\x60\x60";
    expect(render(text, bots)).not.toContain("<img");
    expect(render("@Abc", bots, undefined, false, true)).toContain("<p>@Abc</p>");
  });
});

describe("delegation history", () => {
  const bot = { ...scout, avatar: "/scout.png" };
  function render(outcome: MessageView["outcome"], needs = false, text = "Done") {
    const task = { bot: bot.id, name: bot.name, tab: "tab" };
    const message = { task, text, outcome, attachments: [] };
    return renderToStaticMarkup(createElement(MentionBots.Provider, { value: [bot] },
      createElement(TaskResult, { message, mention, bot, needs, onOpen: () => {} }),
    ));
  }

  it("keeps the sent line and adds the reply as a second link to the same bot", () => {
    const waiting = render(null);
    expect(waiting).toContain("Sent a message to");
    expect(waiting).not.toContain("reported back");
    expect(waiting.match(/<button /g)).toHaveLength(1);
    const reported = render({ kind: "done" });
    expect(reported.indexOf("Sent a message to")).toBeGreaterThan(-1);
    expect(reported.indexOf("reported back")).toBeGreaterThan(reported.indexOf("Sent a message to"));
    expect(reported.match(/title="Open task with Scout Lee"/g)).toHaveLength(2);
    expect(reported.match(/src="\/scout.png"/g)).toHaveLength(2);
  });

  it("keeps the original recipient visible for pending input, a stop and an empty report", () => {
    for (const [html, status] of [
      [render(null, true), "needs your input"],
      [render({ kind: "stopped" }), "Stopped work with"],
      [render({ kind: "done" }, false, ""), "returned no result"],
    ]) {
      expect(html).toContain("Sent a message to");
      expect(html).toContain(status);
      expect(html.match(/<img /g)).toHaveLength(2);
      expect(html).not.toContain("reported back");
    }
  });
});
