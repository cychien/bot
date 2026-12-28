import { describe, expect, it } from "vitest";
import { toolGuide, toolSchema } from "../../box/src/toolGuides";
import { ADDRESS_KINDS, EVENT_KINDS } from "../../gateway/src/connector";
import { API_PROVIDERS, BUILT_INS } from "../../gateway/src/connectors/recipes";
import { addressRequest } from "../src/addresses";
import { parseAutomation } from "../src/automations";
import { T0 } from "./harness";

describe("what a bot reads before it asks for something", () => {
  it("offers every connection that Bucky can make", () => {
    const { properties } = toolSchema("request_connector")!.inputSchema as { properties: { provider: { enum: string[] } } & Record<string, unknown> };
    expect(new Set(properties.provider.enum)).toEqual(new Set([...Object.keys(BUILT_INS), ...Object.keys(API_PROVIDERS), "api", ...ADDRESS_KINDS]));
    const asked = { id: "typeform-orders", provider: "webhook", name: "Typeform", reason: "Tell you about each new order.", steps: "1. Open your form." };
    expect(Object.keys(properties)).toEqual(expect.arrayContaining(Object.keys(asked)));
    expect(addressRequest(asked)).toEqual(asked);
  });

  it("names every event a trigger can listen to", () => {
    const guide = toolGuide("change_setting.trigger")!;
    expect(EVENT_KINDS.filter((kind) => !guide.includes(`'${kind}'`))).toEqual([]);
  });

  it("gives times and fields that are taken as they stand", () => {
    const guide = toolGuide("change_setting.trigger")!;
    const until = /until, a time in the owner's timezone such as '([^']+)'/.exec(guide)![1];
    const clock = { now: T0, timezone: "Asia/Taipei" };
    const save = (trigger: object, extra = {}) => parseAutomation("reply", { title: "Reply", prompt: "Say what they answered.", trigger, ...extra }, clock);
    const wait = { on: "event", connection: "google", event: "google.mail", from: "anyone", filter: { thread_id: "t1" }, once: true, until: until!.replace("2027", "2094") };
    expect(save(wait, { acts: true })).toMatchObject({ trigger: { ...wait, timezone: "Asia/Taipei" }, conversation: "continue", acts: true });
    expect(save({ on: "schedule", cron: "0 * * * *", once: true, until: wait.until }, { check: "async () => ({ found: '' })" })).toMatchObject({ trigger: { on: "schedule", once: true } });
  });
});
