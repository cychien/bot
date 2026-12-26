import { FADE_MS, TextReveal } from "./textReveal";

const GROW_MS = 180;
const EASE = "cubic-bezier(.22,.61,.36,1)";

export interface Size {
  readonly width: number;
  readonly height: number;
}

export const stillness = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Lets a bubble grow with the words written into it: its edges glide outwards and each new word fades in. */
export class BubbleMotion {
  private readonly words = new TextReveal();
  private readonly fades = new WeakMap<HTMLElement, { start: number; fade: Animation }>();
  private growth: { from: Size; to: Size; edges: Animation } | undefined;
  private pause: number | undefined;

  /** `size` is what the bubble grows out of, if anything stood in its place; `shown` are the words that need no entrance. */
  constructor(private size: Size | null, shown: string) {
    this.words.schedule(shown, [], 0);
  }

  update(row: HTMLElement, bubble: HTMLElement, text: string): void {
    if (stillness()) return;
    this.grow(row, bubble);
    this.fadeWords(bubble, text);
  }

  private grow(row: HTMLElement, bubble: HTMLElement): void {
    const to = { width: bubble.offsetWidth, height: bubble.offsetHeight };
    if (this.growth && this.growth.to.width === to.width && this.growth.to.height === to.height) return;
    const from = this.now() ?? to;
    this.growth = undefined;
    this.size = to;
    if (from.width === to.width && from.height === to.height) return;
    const look = getComputedStyle(bubble);
    const round = [look.borderTopLeftRadius, look.borderTopRightRadius, look.borderBottomRightRadius, look.borderBottomLeftRadius].join(" ");
    const timing = { duration: GROW_MS, easing: EASE };
    row.animate({ height: [`${from.height}px`, `${to.height}px`] }, { ...timing, id: "grow" });
    const edges = bubble.animate({ clipPath: [`inset(0 ${to.width - from.width}px ${to.height - from.height}px 0 round ${round})`, `inset(0 0 0 0 round ${round})`] }, timing);
    this.growth = { from, to, edges };
  }

  /** How large the bubble looks at this moment. */
  private now(): Size | null {
    const progress = this.growth?.edges.effect?.getComputedTiming().progress;
    if (!this.growth || progress == null) return this.size;
    const { from, to } = this.growth;
    return { width: from.width + (to.width - from.width) * progress, height: from.height + (to.height - from.height) * progress };
  }

  private fadeWords(bubble: HTMLElement, text: string): void {
    const spans = [...bubble.querySelectorAll<HTMLElement>("[data-word]")];
    const now = performance.now();
    const starts = this.words.schedule(text, spans.map((span) => Number(span.dataset.word)), now);
    for (const span of spans) {
      const start = starts.get(Number(span.dataset.word));
      const before = this.fades.get(span);
      if (before?.start === start) continue;
      before?.fade.cancel();
      this.fades.delete(span);
      if (start === undefined) continue;
      const fade = span.animate([{ opacity: 0, filter: "blur(2px)" }, { opacity: 1, filter: "blur(0)" }], { duration: FADE_MS, delay: start - now, fill: "backwards", easing: EASE });
      this.fades.set(span, { start, fade });
    }
    if (!starts.size) return;
    window.clearTimeout(this.pause);
    bubble.dataset.revealing = "";
    this.pause = window.setTimeout(() => delete bubble.dataset.revealing, FADE_MS);
  }
}
