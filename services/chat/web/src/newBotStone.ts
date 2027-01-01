import { blink, wink } from "./ui/blink";
import { move } from "./ui/motion";
import { hop, SETTLE, SHAKE, tilt, TWINKLE, WIGGLE } from "./ui/stoneMoves";

type Eyes = "glad" | "wide" | "flat";
type Point = { x: number; y: number };

const LOOK = { x: 5, y: 3.6 };

/** Where the text cursor is, near enough to look at; the middle of anything that holds no text. */
function caretOf(field: Element): Point {
  const box = field.getBoundingClientRect();
  if (!(field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement)) return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
  const style = getComputedStyle(field);
  const pen = document.createElement("canvas").getContext("2d")!;
  pen.font = style.font;
  const left = parseFloat(style.paddingLeft);
  const room = field.clientWidth - left * 2;
  const widths = field.value.slice(0, field.selectionStart ?? undefined).split("\n").map((line) => pen.measureText(line).width);
  const last = widths.at(-1)!;
  if (field instanceof HTMLInputElement) return { x: box.left + left + Math.min(last, room), y: box.top + box.height / 2 };
  const rows = widths.reduce((sum, width) => sum + Math.floor(width / room) + 1, 0);
  const y = parseFloat(style.paddingTop) + (rows - 0.5) * parseFloat(style.lineHeight) - field.scrollTop;
  return { x: box.left + left + (last % room), y: box.top + Math.min(y, box.height) };
}

const between = (from: number, to: number) => from + Math.random() * (to - from);

/** Acts out the New bot dialog on its stone: it watches what the owner fills in, and plays when left alone. */
export class NewBotStone {
  private watched: Element | null = null;
  private mood: Eyes | null = null;
  private petted = false;
  private troubled = false;
  private waiting = false;
  private lastAct = -1;
  private acting: Animation | undefined;
  private readonly timers = new Map<string, number>();

  constructor(private readonly root: HTMLElement) {
    this.after("greet", 260, () => {
      this.act(hop(8), 560);
      this.feel("glad", 1100);
      this.watch(this.watched ?? document.activeElement);
    });
    this.keepBlinking();
    this.keepPlaying();
  }

  stop() {
    for (const timer of this.timers.values()) window.clearTimeout(timer);
    this.timers.clear();
  }

  watch(field: Element | null) {
    const form = this.root.closest("form");
    this.watched = field && field !== document.body && !field.contains(form) && !this.root.contains(field) ? field : null;
    this.look();
    this.keepPlaying();
  }

  typed(field: Element) {
    if (!(field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) || field.type === "file") return;
    this.troubled = false;
    this.feel(null);
    this.watch(field);
  }

  /** Brings in the look that was just drawn. */
  drawn() {
    this.troubled = false;
    this.cancel("glance");
    this.act(SETTLE, 300);
    this.twinkle(80);
    this.feel("glad", 700);
    this.keepPlaying();
  }

  pet(on: boolean) {
    this.petted = on;
    if (on) {
      this.act(WIGGLE, 620);
      this.twinkle();
    }
    this.draw();
    this.keepPlaying();
  }

  trouble(on: boolean) {
    this.troubled = on;
    if (on) this.act(SHAKE, 400);
    this.feel(null);
  }

  /** While the bot is being made the stone faces the owner, still, until it flies to the sidebar. */
  wait(on: boolean) {
    this.waiting = on;
    this.feel(null);
    this.look();
  }

  private get svg(): SVGSVGElement | null {
    return this.root.querySelector<SVGSVGElement>("svg[data-stone]");
  }

  private after(name: string, ms: number, run: () => void) {
    this.cancel(name);
    this.timers.set(name, window.setTimeout(run, ms));
  }

  private cancel(name: string) {
    window.clearTimeout(this.timers.get(name));
  }

  private act(frames: Keyframe[], duration: number) {
    const body = this.svg?.querySelector(".stone-body");
    this.acting?.cancel();
    this.acting = body ? move(body, frames, duration, { easing: "linear" }) : undefined;
  }

  private twinkle(delay = 0) {
    const sparkle = this.svg?.querySelector(".gem-sparkle");
    if (sparkle) move(sparkle, TWINKLE, 620, { easing: "linear", delay, fill: "backwards" });
  }

  private feel(mood: Eyes | null, ms = 0) {
    this.mood = mood;
    this.draw();
    if (mood) this.after("mood", ms, () => this.feel(null));
    else this.cancel("mood");
  }

  private draw() {
    const eyes = this.waiting ? null : this.troubled ? "flat" : this.petted ? "glad" : this.mood;
    if (eyes) this.svg?.setAttribute("data-eyes", eyes);
    else this.svg?.removeAttribute("data-eyes");
  }

  private gaze(x: number, y: number) {
    this.svg?.style.setProperty("--look-x", `${x.toFixed(2)}px`);
    this.svg?.style.setProperty("--look-y", `${y.toFixed(2)}px`);
  }

  private look() {
    this.cancel("glance");
    if (!this.watched?.isConnected || this.waiting) return this.gaze(0, 0);
    const from = this.root.getBoundingClientRect();
    const to = caretOf(this.watched);
    const dx = to.x - from.left - from.width / 2;
    const dy = to.y - from.top - from.height / 2;
    const far = Math.hypot(dx, dy) || 1;
    const pull = Math.min(1, far / 120);
    this.gaze((dx / far) * LOOK.x * pull, (dy / far) * LOOK.y * pull);
  }

  private glance([next, ...rest]: [number, number][], hold: number) {
    if (!next) return this.look();
    this.gaze(...next);
    this.after("glance", hold, () => this.glance(rest, hold));
  }

  private wonder() {
    this.act(tilt(Math.random() < 0.5 ? -8 : 8), 1500);
    this.feel("wide", 1300);
  }

  private keepBlinking() {
    this.after("blink", between(2200, 4800), () => {
      const eyes = this.svg;
      if (eyes && !eyes.hasAttribute("data-eyes")) {
        blink(eyes);
        if (Math.random() < 0.25) this.after("blink-again", 360, () => blink(eyes));
      }
      this.keepBlinking();
    });
  }

  private readonly acts = [
    () => this.wonder(),
    () => this.glance([[-LOOK.x, -0.4], [LOOK.x, -0.4]], 620),
    () => this.glance([[2.6, -LOOK.y]], 1300),
    () => {
      this.act(tilt(5), 760);
      if (this.svg) wink(this.svg);
    },
    () => {
      this.act(WIGGLE, 620);
      this.feel("glad", 900);
    },
    () => this.act(hop(6), 520),
  ];

  private keepPlaying() {
    this.after("play", between(3600, 6400), () => {
      if (!this.waiting && !this.troubled && !this.petted) {
        const others = this.acts.map((_, i) => i).filter((i) => i !== this.lastAct);
        this.lastAct = others[Math.floor(Math.random() * others.length)]!;
        this.acts[this.lastAct]!();
      }
      this.keepPlaying();
    });
  }
}
