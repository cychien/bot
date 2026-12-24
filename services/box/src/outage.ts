// A harness gives its model a few tries and then ends the turn, and sits out the minute an error page on the way may ask
// for. So the box tries again by itself, and a harness sees no more than a slow answer.
import { setTimeout as delay } from "node:timers/promises";
import type { SessionId, Stall } from "../../chat/src/wire.ts";

/** Every harness waits longer than this for an answer. */
export const PATIENCE_MS = 4 * 60_000;
const WAITS_MS = [500, 1_000, 2_000, 4_000];
const LONGEST_WAIT_MS = 5_000;
/** What something on the way answers when it cannot reach what is behind it. A 503 may be the model's own, which its
 * harness knows best how to take. */
const UNREACHED = new Set([502, 504, 520, 521, 522, 523, 524, 525, 526, 527, 530]);

export interface ModelWatch {
  /** Returns whether the request may wait for it. */
  unanswered(session: SessionId, stall: Stall, since?: number): boolean;
  answered(session: SessionId): void;
}

export class Unreached extends Error {
  readonly since: number;

  constructor(message: string, since = Date.now()) {
    super(message);
    this.since = since;
  }
}

export function unreached(status: number | undefined): boolean {
  return status === undefined || UNREACHED.has(status);
}

export async function through<T>(attempt: () => Promise<T>, signal: AbortSignal, mayWait: (since: number) => boolean): Promise<T> {
  const started = Date.now();
  for (let tries = 0; ; tries++) {
    try {
      const answer = await attempt();
      if (tries > 0) console.log(`box: a model request got through after ${Math.round((Date.now() - started) / 1000)} s`);
      return answer;
    } catch (error) {
      if (!(error instanceof Unreached) || signal.aborted) throw error;
      if (tries === 0) console.error(`box: a model request did not get through: ${error.message}`);
      if (!mayWait(error.since) || Date.now() - started >= PATIENCE_MS) throw error;
      await delay(WAITS_MS[tries] ?? LONGEST_WAIT_MS, undefined, { signal }).catch(() => {
        throw error;
      });
    }
  }
}
