const UNSEEN_MS = 5 * 60_000;
const LOOK_MS = 60_000;

/** The built script that a page starts with, which is named by its content. A dev server's page has none. */
export function entryOf(page: string): string | null {
  return /<script[^>]*\ssrc="(\/assets\/[^"]+)"/.exec(page)?.[1] ?? null;
}

interface Means {
  /** The page as it began. */
  running: string;
  /** The page as it is now served, or nothing where that cannot be read. */
  newest: () => Promise<string>;
  /** Something is typed or open that a new start would lose. */
  halfDone: () => boolean;
  reload: () => void;
}

/** An app stays open for days, and would go on with the code it began with. It takes the newer one once nobody has
 * looked at it for a while and nothing in it is half done. */
export class Freshness {
  private readonly means: Means;
  private readonly entry: string | null;
  private readonly timer: ReturnType<typeof setInterval>;
  private unseenSince: number | null = null;

  constructor(means: Means) {
    this.means = means;
    this.entry = entryOf(means.running);
    this.timer = setInterval(() => void this.look(), LOOK_MS);
  }

  seen(seen: boolean): void {
    this.unseenSince = seen ? null : Date.now();
  }

  stop(): void {
    clearInterval(this.timer);
  }

  private get unused(): boolean {
    return this.unseenSince !== null && Date.now() - this.unseenSince >= UNSEEN_MS && !this.means.halfDone();
  }

  private async look(): Promise<void> {
    if (!this.entry || !this.unused) return;
    const newest = entryOf(await this.means.newest());
    if (!this.unused) return;
    if (newest && newest !== this.entry) this.means.reload();
    else this.seen(false);
  }
}
