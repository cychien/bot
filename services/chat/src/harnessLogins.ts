import type { ModelLoginView, ModelProvider } from "../../gateway/src/modelauth";
import type { HarnessId } from "./wire";

/** The model sign-in each harness thinks with. */
export const HARNESS_PROVIDER: Record<HarnessId, ModelProvider> = { claude: "anthropic", codex: "openai" };

/** Whether a harness has a model sign-in that still works, one that expired, or none. */
export type Connection = "connected" | "expired" | "none";

export function connectionOf(logins: readonly ModelLoginView[], harness: HarnessId): Connection {
  const own = logins.filter((l) => l.provider === HARNESS_PROVIDER[harness]);
  return own.some((l) => l.state === "ok") ? "connected" : own.length > 0 ? "expired" : "none";
}
