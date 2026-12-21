import type { ConnectionInfo } from "../../src/config";

export interface Authorization {
  provider: string | null;
  url: () => Promise<string>;
}

export interface AccountStatus {
  linked?: string;
  authorize?: Authorization;
}

export interface Attempt {
  bot: string;
  provider: string | null;
  channel: string;
  expires: number;
}

export function matchesReturn(attempt: Attempt, url: URL) {
  const { bot, provider, expires } = attempt;
  const query = url.searchParams;
  if (!(expires > Date.now()) || url.pathname !== `/bots/${encodeURIComponent(bot)}/info` || query.get("section") !== "connections") return false;
  return provider ? query.size === 2 && !!query.get(provider) : query.size === 1;
}

export function connectionState(connections: ConnectionInfo[] | undefined, provider: string, account?: AccountStatus) {
  const connection = connections?.find((c) => c.provider === provider && !c.pending && !c.proposal);
  const paused = connection?.enabled === false;
  const installed = !!(connection || account?.linked);
  const signIn = !!account?.authorize && installed;
  const connected = installed && !paused && !signIn;
  return {
    connection,
    installed,
    connected,
    detail: paused ? "Paused" : signIn ? "Sign in to verify access" : connection?.label ?? account?.linked,
    action: paused ? "Resume" : signIn ? "Sign in" : connected ? "Configure" : "Connect",
  };
}
