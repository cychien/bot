import type { ClientFrame } from "../../src/clientwire";

export interface Shown {
  bot: string;
  tab: string;
}

/** Tells the Desk which conversation this device has in front of a person: it pushes nothing about that one. One they
 * just brought there is marked `opened`, so its bot wakes before they write. A reconnect tells of the same one again,
 * unmarked. */
export class Front {
  private shown: Shown | null = null;
  private opened = false;

  constructor(private readonly send: (frame: ClientFrame) => boolean) {}

  /** `returned` when the person came back to a page that never stopped showing it. */
  show(shown: Shown | null, returned = false): void {
    const brought = shown !== null && (returned || shown.bot !== this.shown?.bot || shown.tab !== this.shown?.tab);
    this.opened = shown !== null && (brought || this.opened);
    this.shown = shown;
    if (this.send({ t: "focus", bot: shown?.bot ?? null, tab: shown?.tab ?? null, ...(this.opened ? { opened: true } : {}) })) this.opened = false;
  }
}
