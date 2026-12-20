import { type Catalogs, DEFAULT_MODEL, type ModelOption, type TabView } from "../../src/clientwire";
import type { HarnessId } from "../../src/wire";

/** The listed option a tab's model is, or undefined when the bot's harness does not list it. No pick is the harness's
 * default: Claude Code's `default`, or the model a harness without one lists first. */
export function optionOf(models: readonly ModelOption[], model: string | null): ModelOption | undefined {
  return models.find((m) => m.value === (model ?? DEFAULT_MODEL)) ?? (model === null ? models[0] : undefined);
}

const EFFORT_LABELS: Record<string, string> = { low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max" };

export function effortLabel(effort: string): string {
  return EFFORT_LABELS[effort] ?? effort.charAt(0).toUpperCase() + effort.slice(1);
}

/** The model's own name ("Opus 5.5", the start of Claude Code's description of it), so the default reads as the model it
 * is; a harness whose descriptions are prose is named by its listed name. */
export function modelName(models: readonly ModelOption[], model: string | null): string {
  const option = optionOf(models, model);
  return option ? optionName(option) : model ?? "Default model";
}

function optionName(option: ModelOption): string {
  return (option.description.includes(" · ") ? option.description.split(" · ")[0]!.trim() : "") || option.name;
}

/** The effort a model starts on when picked: the one last picked for it, while it still takes it. */
export function rememberedEffort(option: ModelOption, efforts: Record<string, string>): string | null {
  const effort = efforts[option.value];
  return effort !== undefined && option.efforts.includes(effort) ? effort : null;
}

export function modelChoices(catalogs: Catalogs, harnesses: HarnessId[], tab: Pick<TabView, "harness" | "model" | "effort">, efforts: Record<string, string>) {
  const current = optionOf(catalogs[tab.harness] ?? [], tab.model);
  const available = harnesses.includes(tab.harness) ? harnesses : [tab.harness, ...harnesses];
  return available.flatMap((harness) => (catalogs[harness] ?? []).map((option) => {
    const selected = harness === tab.harness && option === current;
    const effort = selected ? tab.effort : rememberedEffort(option, efforts);
    const name = optionName(option);
    return { harness, option, selected, effort, name: option.value === DEFAULT_MODEL && name !== option.name ? `${name} (default)` : name };
  }));
}

export type ModelCommand = { kind: "pick" } | { kind: "use"; model: string; effort: string | null };

/** What `/model` or `/effort` typed as a message asks for, as Claude Code reads them: a model or effort it names, or
 * the picker for anything else. Null for any other message. */
export function modelCommand(
  text: string,
  models: readonly ModelOption[],
  current: { model: string | null; effort: string | null },
  efforts: Record<string, string>,
): ModelCommand | null {
  const typed = /^\/(model|effort)(?:\s+(\S+))?$/i.exec(text.trim());
  if (!typed) return null;
  const arg = typed[2]?.toLowerCase();
  if (arg === undefined) return { kind: "pick" };
  if (typed[1]!.toLowerCase() === "model") {
    const option = models.find((m) => m.value.toLowerCase() === arg || m.name.toLowerCase() === arg);
    return option ? { kind: "use", model: option.value, effort: rememberedEffort(option, efforts) } : { kind: "pick" };
  }
  const option = optionOf(models, current.model);
  if (!option) return { kind: "pick" };
  if (arg === "auto") return { kind: "use", model: option.value, effort: null };
  return option.efforts.includes(arg) ? { kind: "use", model: option.value, effort: arg } : { kind: "pick" };
}
