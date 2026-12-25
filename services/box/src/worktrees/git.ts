import { execFile } from "node:child_process";

export interface Ran {
  ok: boolean;
  out: string;
  err: string;
}

export interface GitOptions {
  /** It talks to a remote, so it takes the bot's sign-in. */
  remote?: boolean;
  timeoutMs?: number;
}

export type Git = (cwd: string, args: string[], options?: GitOptions) => Promise<Ran>;

const TIMEOUT_MS = 60_000;

/** Git for the box itself: it never waits for a password, runs no hook of the repository, and takes no lock to look. */
export function gitOf(env: NodeJS.ProcessEnv, signedIn: () => Promise<NodeJS.ProcessEnv>): Git {
  return async (cwd, args, { remote = false, timeoutMs = TIMEOUT_MS } = {}) => {
    const own = { ...(remote ? await signedIn() : env), GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" };
    return new Promise((resolve) => {
      execFile("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd, env: own, timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 }, (error, out, err) => {
        resolve({ ok: !error, out, err: err.trim() || (error?.message ?? "") });
      });
    });
  };
}
