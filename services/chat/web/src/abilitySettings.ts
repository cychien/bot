import type { AbilityView, StepView } from "../../src/abilities";
import type { ConfigValue } from "../../src/abilityFormat";

export function settingsSteps(ability: AbilityView): StepView[] {
  return ability.setup?.steps.filter((step) => {
    if (step.kind === "external") return !step.optional && step.rows.some((row) => row.state === "todo" || row.state === "failed");
    return (step.kind === "connect" || step.kind === "form") && step.rows[0]?.state !== "skipped";
  }) ?? [];
}

export function abilityDetail(ability: AbilityView, nextStep?: (provider: string) => string | undefined): string {
  const pending = settingsSteps(ability).find((step) => !step.optional && step.rows.some((r) => r.state !== "done" && r.state !== "skipped"));
  if (pending?.kind === "connect" && pending.connector) return nextStep?.(pending.connector) ?? pending.title;
  return pending?.title ?? ability.summary;
}

export interface AbilityReturn {
  ability: string;
  picker: string | null;
  returned?: string | null;
  draft: Record<string, ConfigValue>;
}

export const RETURN_KEY = "ability-connection";

export function connectionReturn(bot: string, provider: string | null, resume: AbilityReturn): string {
  return JSON.stringify({ bot, provider, resume, expires: Date.now() + 30 * 60_000 });
}

export function returningAbility(bot: string, query: URLSearchParams, saved: string | null): AbilityReturn | null {
  if (!saved || query.get("section") !== "connections" || query.has("review")) return null;
  try {
    const { bot: from, expires, provider, resume } = JSON.parse(saved);
    if (bot !== from || !(expires > Date.now())) return null;
    if (provider ? !query.get(provider) : query.size !== 1) return null;
    if (typeof resume?.ability !== "string" || !resume.draft || typeof resume.draft !== "object") return null;
    return resume;
  } catch {
    return null;
  }
}
