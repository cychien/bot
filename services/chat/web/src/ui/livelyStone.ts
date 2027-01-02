import { blink, wink } from "./blink";
import { between, LOOK, StoneActor } from "./stoneActor";
import { flip, glint, NOD, type StoneMove, tilt, weightOf, WIGGLE } from "./stoneMoves";

type Point = { x: number; y: number };
type Field = HTMLInputElement | HTMLTextAreaElement;

/** How far away the pointer still draws its eyes. */
const NOTICES_PX = 460;
const COMBO_MS = 1800;

export const isField = (el: Element | null): el is Field => el instanceof HTMLTextAreaElement || (el instanceof HTMLInputElement && el.type !== "file");

/** Where the text cursor is, near enough to look at; the middle of anything that holds no text. */
function caretOf(field: Element): Point {
  const box = field.getBoundingClientRect();
  if (!isField(field)) return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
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

/** A stone with room to play: it watches the pointer and what the owner writes, likes to be touched, and plays when left alone. */
export class LivelyStone extends StoneActor {
  protected petted = false;
  /** The least and most time between two things it does by itself. */
  protected readonly pace: readonly [number, number] = [7000, 13_000];
  private field: Element | null = null;
  private pointer: Point | null = null;
  private lastAct = -1;
  private pokes = 0;
  private trick: Animation | undefined;
  private readonly listening = new AbortController();

  constructor(root: Element) {
    super(root);
    const { signal } = this.listening;
    document.addEventListener("pointermove", (event) => this.follow(event), { signal, passive: true });
    document.addEventListener("selectionchange", () => this.noticeField(), { signal });
    document.addEventListener("input", () => this.noticeField(), { signal });
    root.addEventListener("pointerenter", (event) => (event as PointerEvent).pointerType === "mouse" && this.pet(true), { signal });
    root.addEventListener("pointerleave", () => this.pet(false), { signal });
    root.addEventListener("pointerdown", () => this.press(), { signal });
    queueMicrotask(() => {
      if (signal.aborted) return;
      this.keepBlinking();
      this.keepPlaying();
    });
  }

  override stop() {
    this.listening.abort();
    super.stop();
  }

  protected get idle() {
    return this.shown && !this.petted && !this.mood && !this.pointer && this.life !== "making" && this.life !== "working";
  }

  protected override get eyes() {
    return this.mood ?? (this.petted ? "glad" : null);
  }

  /** It blinks by its own clock, as it is looked at more closely than a row of a list. */
  protected override stayAwake() {
    return () => {};
  }

  protected watch(field: Element | null, ms?: number) {
    this.field = field;
    this.pointer = null;
    this.look();
    if (ms) this.after("field", ms, () => this.watch(null));
    else this.cancel("field");
    this.keepPlaying();
  }

  protected noticeField() {
    if (isField(document.activeElement)) this.watch(document.activeElement, 2600);
  }

  protected pet(on: boolean) {
    if (this.life === "making") return;
    this.petted = on;
    if (on && this.trick?.playState !== "running") {
      this.play(WIGGLE);
      if (this.svg) glint(this.svg);
    }
    this.draw();
    this.keepPlaying();
  }

  /** Gives way under a finger, and springs back once it is let go. */
  protected press() {
    if (this.life === "making") return;
    this.pokes++;
    this.after("combo", COMBO_MS, () => (this.pokes = 0));
    if (this.trick?.playState === "running") return;
    const svg = this.svg;
    svg?.setAttribute("data-pressed", "");
    const release = new AbortController();
    const signal = AbortSignal.any([release.signal, this.listening.signal]);
    for (const end of ["pointerup", "pointercancel"]) {
      document.addEventListener(end, () => {
        release.abort();
        svg?.removeAttribute("data-pressed");
        if (end === "pointerup") this.poke();
      }, { signal });
    }
  }

  /** The more it is poked in a row, the more it makes of it. */
  private poke() {
    const svg = this.svg;
    if (!svg) return;
    this.feel("glad", 1100);
    if (this.pokes >= 4) {
      this.pokes = 0;
      glint(svg, 260);
      this.trick = this.play(flip(Math.random() < 0.5 ? -1 : 1, weightOf(svg)));
    } else this.trick = this.hop(...[[9], [11, 4], [13, 6, 3]][this.pokes - 1] ?? [9]);
  }

  private follow(event: PointerEvent) {
    if (event.pointerType !== "mouse" || this.life === "making" || !this.svg) return;
    const box = this.root.getBoundingClientRect();
    const near = Math.hypot(event.clientX - box.left - box.width / 2, event.clientY - box.top - box.height / 2) < NOTICES_PX;
    if (!near && !this.pointer) return;
    this.pointer = near ? { x: event.clientX, y: event.clientY } : null;
    this.look();
    this.after("pointer", 1600, () => {
      this.pointer = null;
      this.look();
      this.keepPlaying();
    });
  }

  protected override look() {
    const to = this.pointer ?? (this.field?.isConnected ? caretOf(this.field) : null);
    if (!to) return super.look();
    this.cancel("gaze");
    const from = this.root.getBoundingClientRect();
    const dx = to.x - from.left - from.width / 2;
    const dy = to.y - from.top - from.height / 2;
    const far = Math.hypot(dx, dy) || 1;
    const pull = Math.min(1, far / 120);
    this.gaze((dx / far) * LOOK.x * pull, (dy / far) * LOOK.y * pull);
  }

  private glance([next, ...rest]: [number, number][], hold: number) {
    if (!next) return this.look();
    this.gaze(...next);
    this.after("gaze", hold, () => this.glance(rest, hold));
  }

  private keepBlinking() {
    this.after("blink", between(2200, 4800), () => {
      const eyes = this.svg;
      if (eyes && this.shown && !eyes.hasAttribute("data-eyes")) {
        blink(eyes);
        if (Math.random() < 0.25) this.after("blink-again", 300, () => blink(eyes));
      }
      this.keepBlinking();
    });
  }

  private actOut(act: StoneMove, mood: "glad" | "wide" | null = null, ms = 0) {
    this.play(act);
    if (mood) this.feel(mood, ms);
  }

  private readonly acts = [
    () => this.actOut(tilt(Math.random() < 0.5 ? -8 : 8), "wide", 1300),
    () => this.glance([[-LOOK.x, -0.4], [LOOK.x, -0.4]], 620),
    () => this.glance([[2.6, -LOOK.y]], 1300),
    () => {
      this.actOut(tilt(5, 760));
      if (this.svg) wink(this.svg);
    },
    () => this.actOut(WIGGLE, "glad", 900),
    () => this.hop(6),
    () => this.actOut(NOD),
    () => this.svg && glint(this.svg),
  ];

  protected keepPlaying() {
    this.after("play", between(...this.pace), () => {
      if (this.idle) {
        const others = this.acts.map((_, i) => i).filter((i) => i !== this.lastAct);
        this.lastAct = others[Math.floor(Math.random() * others.length)]!;
        this.acts[this.lastAct]!();
      }
      this.keepPlaying();
    });
  }
}
