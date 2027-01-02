import { LivelyStone } from "./ui/livelyStone";
import { SHAKE } from "./ui/stoneMoves";

/** Acts out the New bot dialog on its stone: it keeps its eyes on the field the owner fills in. */
export class NewBotStone extends LivelyStone {
  protected override readonly pace = [3600, 6400] as const;
  private troubled = false;
  private waiting = false;

  constructor(root: HTMLElement) {
    super(root);
    this.after("greet", 260, () => {
      this.cheer([8]);
      this.attend(document.activeElement);
    });
  }

  attend(field: Element | null) {
    const form = this.root.closest("form");
    this.watch(field && field !== form && form?.contains(field) && !this.root.contains(field) ? field : null);
  }

  typed() {
    this.troubled = false;
    this.feel(null);
  }

  /** Greets the look that was just drawn. */
  drawn() {
    this.troubled = false;
    this.feel("glad", 700);
    this.look();
    this.keepPlaying();
  }

  trouble(on: boolean) {
    this.troubled = on;
    if (on) this.play(SHAKE);
    this.feel(null);
  }

  /** While the bot is being made the stone faces the owner, still, until it flies to the sidebar. */
  wait(on: boolean) {
    this.waiting = on;
    this.feel(null);
    this.look();
  }

  protected override get idle() {
    return super.idle && !this.waiting && !this.troubled;
  }

  protected override get eyes() {
    return this.waiting ? null : this.troubled ? "flat" : super.eyes;
  }

  protected override noticeField() {
    this.attend(document.activeElement);
  }

  /** A press on it draws another look. */
  protected override press() {}

  protected override look() {
    if (!this.waiting) return super.look();
    this.cancel("gaze");
    this.gaze(0, 0);
  }
}
