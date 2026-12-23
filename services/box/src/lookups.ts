import type { IncomingHttpHeaders } from "node:http";

const KEEP_MS = 7 * 24 * 3600_000;
/** Each account and version of a harness asks its own few. */
const REMEMBERED = 32;

export interface Answer {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

interface Round {
  next: Promise<Answer>;
  told: WeakSet<object>;
}

/** What a harness looks up as it starts, and makes its first answer wait for, changes by the week. So the last answer is
 * given at once and the next asked for behind it. */
export class Lookups {
  private readonly last = new Map<string, { answer: Answer; at: number }>();
  private readonly rounds = new Map<string, Round>();
  private readonly now: () => number;
  private readonly lasts: (answer: Answer) => boolean;

  constructor(now: () => number = Date.now, lasts = ({ status }: Answer) => status === 200) {
    this.now = now;
    this.lasts = lasts;
  }

  /** An `asker` that asks again before the next answer came found something wrong with the last, and waits. */
  get(key: string, asker: object, ask: () => Promise<Answer>): Promise<Answer> {
    const held = this.last.get(key);
    const last = held && this.now() - held.at < KEEP_MS ? held.answer : null;
    let round = this.rounds.get(key);
    if (!round) {
      const next = ask()
        .then((answer) => {
          if (this.lasts(answer)) this.remember(key, answer);
          return answer;
        })
        .catch((error) => {
          if (last) return last;
          throw error;
        })
        .finally(() => this.rounds.delete(key));
      round = { next, told: new WeakSet() };
      this.rounds.set(key, round);
    }
    if (!last || round.told.has(asker)) return round.next;
    round.told.add(asker);
    return Promise.resolve(last);
  }

  private remember(key: string, answer: Answer): void {
    this.last.delete(key);
    this.last.set(key, { answer, at: this.now() });
    if (this.last.size > REMEMBERED) this.last.delete(this.last.keys().next().value!);
  }
}
