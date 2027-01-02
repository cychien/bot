import type { StoneLife } from "../stoneLife";
import { blink, keepAwake } from "./blink";
import { move } from "./motion";
import { glint, hops, NOD, type StoneMove, SWAY, tilt, weightOf } from "./stoneMoves";

type Eyes = "glad" | "wide" | "flat";

/** Tells what a stone stands on that it came down. It bubbles; `detail` is the force, from 0 to 1. */
export const LANDED = "stone-landed";

export const LOOK = { x: 5, y: 3.6 };
const LEAN_DEGREES = 3.2;

export const between = (from: number, to: number) => from + Math.random() * (to - from);

/** Moves one stone, and acts out what its bot does. */
export class StoneActor {
  protected mood: Eyes | null = null;
  protected life: StoneLife | undefined;
  private parts: Animation[] = [];
  private rest: (() => void) | undefined;
  private readonly timers = new Map<string, number>();

  constructor(protected readonly root: Element) {}

  stop() {
    for (const timer of this.timers.values()) window.clearTimeout(timer);
    this.timers.clear();
    this.rest?.();
    this.rest = undefined;
    this.gaze(0, 0);
    this.mood = null;
    if (this.life !== "making") this.svg?.removeAttribute("data-eyes");
  }

  /** What its bot does from now on. A change is acted out; what it did when the stone first showed is not. */
  become(life: StoneLife | undefined, first: boolean) {
    const last = this.life;
    this.life = life;
    this.cancel("life");
    this.rest?.();
    this.rest = undefined;
    if (life === "making") this.rest = this.sleep();
    else if (life) this.rest = this.stayAwake();
    if (first) return this.look();
    if (last === "making" && life) this.cheer([8, 3]);
    else if (life === "working") this.perk();
    else if (life === "asking") this.ask();
    else if (last === "working" && life === "awake") this.after("life", 450, () => this.mood || this.hop(6));
    this.look();
  }

  /** It has something new for the owner. */
  cheer(heights: readonly number[] = [9, 4]) {
    if (this.hop(...heights)) this.feel("glad", 1200);
  }

  protected get svg(): SVGSVGElement | null {
    return this.root instanceof SVGSVGElement ? this.root : this.root.querySelector<SVGSVGElement>("svg[data-stone]");
  }

  protected get shown() {
    return !document.hidden && !!this.svg?.checkVisibility();
  }

  protected stayAwake(): () => void {
    return keepAwake(this.svg!);
  }

  protected after(name: string, ms: number, run: () => void) {
    this.cancel(name);
    this.timers.set(name, window.setTimeout(run, ms));
  }

  protected cancel(name: string) {
    window.clearTimeout(this.timers.get(name));
  }

  protected play(act: StoneMove): Animation | undefined {
    const svg = this.svg;
    for (const part of this.parts) part.cancel();
    this.cancel("landing");
    const played = (name: string, frames: Keyframe[] | undefined) => {
      const part = frames && svg?.querySelector(name);
      return part ? move(part, frames, act.ms, { easing: "linear" }) : undefined;
    };
    const body = played(".stone-body", act.body);
    this.parts = [body, played(".stone-lag", act.eyes), played(".stone-shadow", act.shadow), played(".stone-spin", act.spin)].filter((part) => part !== undefined);
    if (body && act.landings) this.land(act.landings, 0);
    return body;
  }

  protected hop(...heights: number[]): Animation | undefined {
    const svg = this.svg;
    if (!svg) return;
    if (heights[0]! > 7) glint(svg, 200);
    return this.play(hops(heights, weightOf(svg)));
  }

  private land([landing, ...later]: NonNullable<StoneMove["landings"]>, now: number) {
    if (!landing) return;
    this.after("landing", landing.at - now, () => {
      this.svg?.dispatchEvent(new CustomEvent(LANDED, { bubbles: true, detail: landing.force }));
      this.land(later, landing.at);
    });
  }

  protected feel(mood: Eyes | null, ms = 0) {
    this.mood = mood;
    this.draw();
    if (mood) this.after("mood", ms, () => this.feel(null));
    else this.cancel("mood");
  }

  protected get eyes(): Eyes | null {
    return this.mood;
  }

  protected draw() {
    if (this.life === "making") return;
    if (this.eyes) this.svg?.setAttribute("data-eyes", this.eyes);
    else this.svg?.removeAttribute("data-eyes");
  }

  /** Turns its eyes, and leans its body after them. */
  protected gaze(x: number, y: number) {
    const style = this.svg?.style;
    style?.setProperty("--look-x", `${x.toFixed(2)}px`);
    style?.setProperty("--look-y", `${y.toFixed(2)}px`);
    style?.setProperty("--lean", `${((x / LOOK.x) * LEAN_DEGREES).toFixed(2)}deg`);
  }

  /** Looks where it has reason to. */
  protected look() {
    this.cancel("gaze");
    if (this.life === "working") this.after("gaze", 500, () => this.read());
    else this.gaze(0, 0);
  }

  /** Goes over its work line by line, and looks up now and then to think. */
  private read() {
    const y = between(1.6, LOOK.y);
    const steps = [-1, -0.35, 0.35, 1].map((x) => () => this.gaze(x * LOOK.x * 0.9, y));
    const next = () => {
      const step = steps.shift();
      if (step) {
        step();
        return this.after("gaze", between(230, 430), next);
      }
      if (Math.random() < 0.6) return this.read();
      this.gaze(between(-3, 3), -LOOK.y);
      if (this.svg) blink(this.svg);
      this.after("gaze", between(1100, 2000), () => this.read());
    };
    next();
  }

  /** Takes notice of new work. */
  private perk() {
    if (this.play(NOD)) this.feel("wide", 420);
  }

  /** Waits for the owner's answer with its head to one side, and again each time a while has gone by. */
  private ask() {
    if (this.shown && this.play(tilt(Math.random() < 0.5 ? -9 : 9, 1700))) this.feel("wide", 1400);
    this.after("life", between(16_000, 26_000), () => this.ask());
  }

  private sleep(): (() => void) | undefined {
    const body = this.svg?.querySelector(".stone-body");
    const sway = body && move(body, SWAY, 2400, { easing: "linear", iterations: Infinity });
    if (!sway) return;
    return () => {
      const { rotate } = getComputedStyle(body);
      sway.cancel();
      move(body, [{ rotate }, { rotate: "0deg" }], 160);
    };
  }
}
