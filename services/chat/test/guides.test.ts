import { describe, expect, it } from "vitest";
import { BUCKY_RULES } from "../../box/src/bucky";
import { toolGuide, toolSchema } from "../../box/src/toolGuides";
import { ADDRESS_KINDS, EVENT_KINDS } from "../../gateway/src/connector";
import { API_PROVIDERS, BUILT_INS, proposal } from "../../gateway/src/connectors/recipes";
import { addressRequest } from "../src/addresses";
import { parseAutomation, strayFields } from "../src/automations";
import { T0 } from "./harness";

describe("what a bot reads before it asks for something", () => {
  it("offers every connection that Bucky can make", () => {
    const { properties } = toolSchema("request_connector")!.inputSchema as { properties: { provider: { enum: string[] } } & Record<string, unknown> };
    expect(new Set(properties.provider.enum)).toEqual(new Set([...Object.keys(BUILT_INS), ...Object.keys(API_PROVIDERS), "api", "env", ...ADDRESS_KINDS]));
    const asked = { id: "typeform-orders", provider: "webhook", name: "Typeform", reason: "Tell you about each new order.", steps: "1. Open your form." };
    expect(Object.keys(properties)).toEqual(expect.arrayContaining(Object.keys(asked)));
    expect(addressRequest(asked)).toEqual(asked);
  });

  it("keeps owner-entered keys on the card and requires consent for bot-created keys", () => {
    const guide = toolGuide("request_connector")!;
    expect(guide).toContain("Signing in alone authorizes no new keys");
    expect(guide).toContain("Never request root or global administrator keys");
    expect(guide).toContain("have the owner enter it on the card");
    expect(guide).toContain("explicitly approving creation and storage");
    expect(guide).toContain("without printing it");
  });

  it("gives examples of keys that are taken as they stand", () => {
    const guide = toolGuide("request_connector")!;
    const examples = [...guide.matchAll(/definition (\{.+?\})/g)].map(([, shown]) => JSON.parse(shown!.replace(/([{,])(\w+):/g, '$1"$2":')));
    expect(examples.map((definition) => ("vars" in definition ? "env" : "api"))).toEqual(["api", "env"]);
    for (const definition of examples) expect(proposal({ id: "service", provider: "vars" in definition ? "env" : "api", reason: "Read the bill.", definition })).toMatchObject({ definition });
  });

  it("names every event a trigger can listen to", () => {
    const guide = toolGuide("change_setting.trigger")!;
    expect(EVENT_KINDS.filter((kind) => !guide.includes(`'${kind}'`))).toEqual([]);
  });

  it("gives an example that is taken as it stands", () => {
    const guide = toolGuide("change_setting.trigger")!;
    const shown = /as in body \{ title, prompt, check, trigger: (\{.+?\}) \}\./.exec(guide)![1]!;
    const check = /names the thread, them or the matter anywhere: (async .+?\}\))\.\n/.exec(guide)![1]!;
    const wait = JSON.parse(shown.replaceAll("'", '"').replace(/([{,] )(\w+):/g, '$1"$2":').replace('"2027', '"2094'));
    const save = (trigger: object, extra = {}) => parseAutomation("reply", { title: "Reply", prompt: "Say what they answered.", trigger, ...extra }, { now: T0, timezone: "Asia/Taipei" });
    expect(strayFields({ trigger: wait })).toBeNull();
    expect(save(wait, { check, acts: true })).toMatchObject({ trigger: { ...wait, timezone: "Asia/Taipei" }, check, conversation: "continue", acts: true });
    expect(save({ on: "schedule", cron: "0 * * * *", once: true, until: wait.until }, { check: "async () => ({ found: '' })" })).toMatchObject({ trigger: { on: "schedule", once: true } });
  });

  it("knows before it reads any guide that a service can tell it", () => {
    expect(BUCKY_RULES).toContain("request_connector gives you an address at once that the service can notify");
  });

  it("begins with what was asked for", () => {
    for (const [section, kind] of Object.entries({ trigger: "To hear of something,", routine: "To hear of something,", memory: "To remember", skill: "A skill:" })) expect(toolGuide(`change_setting.${section}`)!.slice(0, 700)).toContain(kind);
  });

  it("says when a check is right before a bot that reads in pieces may stop", () => {
    for (const section of ["routine", "trigger"]) expect(toolGuide(`change_setting.${section}`)!.slice(0, 2200)).toMatch(/Always write one for what a rule settles for certain.+In doubt leave check out\./s);
  });
});
