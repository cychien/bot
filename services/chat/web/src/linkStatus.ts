export type LinkState = "connecting" | "open" | "offline" | "signed-out";

/** How long a dropped link may take to come back before the page says it is offline, so a server restart's quick
 * reconnect does not flash it. */
export const OFFLINE_AFTER_MS = 3_000;

/** What the page says about its link: a drop reads as connecting, and as offline only once it stays down. */
export class LinkStatus {
  private dropping: ReturnType<typeof setTimeout> | null = null;
  private offline = false;

  constructor(private readonly report: (state: LinkState) => void) {}

  connecting(): void {
    if (!this.offline) this.report("connecting");
  }

  opened(): void {
    this.settle();
    this.report("open");
  }

  dropped(): void {
    this.connecting();
    this.dropping ??= setTimeout(() => {
      this.dropping = null;
      this.offline = true;
      this.report("offline");
    }, OFFLINE_AFTER_MS);
  }

  signedOut(): void {
    this.settle();
    this.report("signed-out");
  }

  settle(): void {
    if (this.dropping) clearTimeout(this.dropping);
    this.dropping = null;
    this.offline = false;
  }
}
