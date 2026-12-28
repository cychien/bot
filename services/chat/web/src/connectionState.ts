import type { ConnectionInfo } from "../../src/config";

export interface Authorization {
  provider: string | null;
  url: () => Promise<string>;
}

export interface AccountStatus {
  identity?: string;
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
  const connection = connections?.find((c) => c.provider === provider && c.id === provider && !c.pending && !c.proposal);
  const paused = connection?.enabled === false;
  const ended = !paused && !!connection?.ended;
  const installed = !!connection || !!account?.identity;
  const signIn = !!account?.authorize && installed;
  const connected = installed && !paused && !ended && !signIn;
  return {
    connection,
    installed,
    ended,
    connected,
    detail: paused ? "Paused" : ended ? "Access ended" : signIn ? "Sign in to verify access" : account?.identity ? "Signed in as " + account.identity : connection?.label,
    action: paused ? "Resume" : ended ? "Reconnect" : signIn ? "Sign in" : connected ? "Configure" : "Connect",
  };
}
