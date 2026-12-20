import type { ModelLoginView } from "../../../gateway/src/modelauth";

export { HARNESSES, HARNESS_NAMES } from "../../src/wire";
export { HARNESS_PROVIDER, type Connection, connectionOf } from "../../src/harnessLogins";

export function isChatGPTAccount(login: ModelLoginView): boolean {
  return login.provider === "openai" && login.kind === "subscription" && /^ChatGPT \([^\s()]+@[^\s()]+\)$/.test(login.label);
}

export function visibleLogins(logins: readonly ModelLoginView[], selected: string | undefined): ModelLoginView[] {
  const accounts = new Map<string, ModelLoginView>();
  for (const login of logins) {
    const key = isChatGPTAccount(login) ? login.label.toLowerCase() : login.id;
    const previous = accounts.get(key);
    if (previous && login.id !== selected) {
      if (previous.id === selected) continue;
      if (previous.state === "ok" && login.state === "expired") continue;
      if (previous.state === login.state && previous.createdAt >= login.createdAt) continue;
    }
    accounts.set(key, login);
  }
  return [...accounts.values()];
}
