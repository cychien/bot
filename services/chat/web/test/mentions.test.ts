import { createElement, createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { type BotMention, type BotView, MENTION_LIMIT, parseClientFrame } from "../../src/clientwire";
import { MentionBots, MessageInput, OwnerText } from "../src/CommandText";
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
    }
    expect(render(bot, true)).toContain(input + "</textarea>");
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
