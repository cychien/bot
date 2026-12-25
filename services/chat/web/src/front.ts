import type { ClientFrame } from "../../src/clientwire";

export interface Shown {
  bot: string;
  tab: string;
}

export class Front {
  private shown: Shown | null = null;
  private opened = false;

  constructor(private readonly send: (frame: ClientFrame) => boolean) {}

  /** `here`: whether the owner uses the page now. Said again after each reply, it tells the Desk that they saw it. */
  show(shown: Shown | null, here: boolean): void {
    const brought = shown !== null && (shown.bot !== this.shown?.bot || shown.tab !== this.shown?.tab);
    this.opened = shown !== null && (brought || this.opened);
    this.shown = shown;
    if (this.send({ t: "focus", bot: shown?.bot ?? null, tab: shown?.tab ?? null, here, ...(this.opened ? { opened: true } : {}) })) this.opened = false;
  }
}
