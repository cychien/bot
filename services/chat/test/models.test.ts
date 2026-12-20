// The client's model picker: what `/model` and `/effort` typed as a message ask for, and how a tab's model reads.
import { describe, expect, it } from "vitest";
import type { ModelOption } from "../src/clientwire";
import { modelChoices, modelCommand, modelName, rememberedEffort } from "../web/src/models";
import { EMPTY, reduce } from "../web/src/store";

const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const MODELS: ModelOption[] = [
  { value: "default", name: "Default (recommended)", description: "Sonnet 5.5 · Efficient for routine tasks", efforts: EFFORTS },
  { value: "opus", name: "Opus", description: "Opus 5.5 · Best for everyday, complex tasks", efforts: EFFORTS },
  { value: "haiku", name: "Haiku", description: "Haiku 4.5 · Fastest for quick answers", efforts: [] },
];

describe("the model picker", () => {
  it("lists installed agents' models together and keeps each choice tied to its agent and effort", () => {
    const codex = { value: "sol", name: "GPT-6.1-Sol", description: "A fast model.", efforts: ["low", "medium"] };
    const catalogs = { claude: MODELS, codex: [codex] };
    const tab = { harness: "codex" as const, model: null, effort: null };
    const efforts = { opus: "high", haiku: "high", sol: "medium" };
    const choices = modelChoices(catalogs, ["claude", "codex"], tab, efforts);
    expect(choices.map((c) => [c.harness, c.name, c.selected, c.effort])).toEqual([
      ["claude", "Sonnet 5.5 (default)", false, null],
      ["claude", "Opus 5.5", false, "high"],
      ["claude", "Haiku 4.5", false, null],
      ["codex", "GPT-6.1-Sol", true, null],
    ]);
    expect(modelChoices(catalogs, ["codex"], tab, efforts).map((c) => c.option)).toEqual([codex]);
    expect(modelChoices({}, ["codex"], tab, efforts)).toEqual([]);
  });

  it("names a tab's model as the model it is, the default included", () => {
    expect([null, "default", "opus", "haiku", "claude-fable-5-1"].map((m) => modelName(MODELS, m))).toEqual(["Sonnet 5.5", "Sonnet 5.5", "Opus 5.5", "Haiku 4.5", "claude-fable-5-1"]);
    expect(modelName([], null)).toBe("Default model");
  });

  it("on a harness with no `default`, reads no pick as the model it lists first, named by its listed name", () => {
    const codex: ModelOption[] = [
      { value: "gpt-6.3-astra", name: "GPT-6.3-Astra", description: "Our most capable and intuitive model.", efforts: ["low", "high"] },
      { value: "gpt-6-luna", name: "GPT-6-Luna", description: "Fast and affordable model for easier tasks.", efforts: [] },
    ];
    expect([null, "gpt-6-luna", "default"].map((m) => modelName(codex, m))).toEqual(["GPT-6.3-Astra", "GPT-6-Luna", "default"]);
    expect(modelCommand("/effort high", codex, { model: null, effort: null }, {})).toEqual({ kind: "use", model: "gpt-6.3-astra", effort: "high" });
  });

  it("starts a picked model on the effort last picked for it, while it still takes it", () => {
    expect(rememberedEffort(MODELS[1]!, { opus: "max", default: "low" })).toBe("max");
    expect(rememberedEffort(MODELS[1]!, { default: "low" })).toBe(null);
    expect(rememberedEffort(MODELS[2]!, { haiku: "high" })).toBe(null);
  });

  it("reads /model and /effort as Claude Code does, and opens the picker for anything it cannot use", () => {
    const current = { model: "opus", effort: "high" };
    const efforts = { haiku: "low", default: "medium" };
    const read = (text: string) => modelCommand(text, MODELS, current, efforts);
    expect(read("/model")).toEqual({ kind: "pick" });
    expect(read(" /effort ")).toEqual({ kind: "pick" });
    expect(read("/model Haiku")).toEqual({ kind: "use", model: "haiku", effort: null });
    expect(read("/model default")).toEqual({ kind: "use", model: "default", effort: "medium" });
    expect(read("/model sonnet[1m]")).toEqual({ kind: "pick" });
    expect(read("/effort max")).toEqual({ kind: "use", model: "opus", effort: "max" });
    expect(read("/effort auto")).toEqual({ kind: "use", model: "opus", effort: null });
    expect(read("/effort turbo")).toEqual({ kind: "pick" });
    expect(modelCommand("/effort low", MODELS, { model: null, effort: null }, {})).toEqual({ kind: "use", model: "default", effort: "low" });
    expect(modelCommand("/effort low", MODELS, { model: "haiku", effort: null }, {})).toEqual({ kind: "pick" });
    expect(read("/model opus please")).toBe(null);
    expect(read("/models")).toBe(null);
    expect(read("use /model")).toBe(null);
  });

  it("keeps each bot's models as its Sprite last listed them, and reads a cache saved before models", () => {
    const listed = reduce(EMPTY, { kind: "frame", frame: { t: "event", seq: 3, kind: "models", bot: "brew", models: MODELS } });
    expect(listed.models).toEqual({ brew: MODELS });
    const old = { ...EMPTY, bots: [{ id: "brew", name: "brew", online: true, state: "ready", job: null }], tabs: [{ id: "main:brew", bot: "brew", title: "Main", main: true, closedAt: null, running: false, queued: false, lastActivityAt: 0 }] };
    delete (old as { models?: unknown }).models;
    const restored = reduce(EMPTY, { kind: "restore", state: old as never });
    expect(restored.models).toEqual({});
    expect(restored.bots[0]).toMatchObject({ model: null, efforts: {} });
    expect(restored.tabs[0]).toMatchObject({ model: null, effort: null });
  });
});
