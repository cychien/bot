import { stillness } from "./bubbleMotion";
import { move } from "./ui/motion";

const GROW_MS = 400;
const SHRINK_MS = 320;
const FADE_MS = 200;
const RETURN_MS = 250;
const STEP_PX = 32;

export interface Box {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

interface Likeness {
  readonly x: number;
  readonly y: number;
  readonly scale: number;
  readonly transform: string;
  readonly clipPath: string;
}

interface Shape {
  /** The part of it that is on screen. */
  readonly seen: Box;
  readonly radii: readonly number[];
  /** Whether a taller surface shows its top there, as a page does, and not its middle, as a picture does. */
  readonly fromTop: boolean;
}

/** How a surface at `at`, which shows its file at `look`, is drawn to look like `box`: scaled until the file covers it, then cut along its edges. */
export function likeness(at: Box, look: Box, box: Box, { seen, radii, fromTop }: Shape): Likeness {
  const scale = Math.max(box.width / look.width, box.height / look.height);
  const left = look.x - at.x + (look.width - box.width / scale) / 2;
  const top = look.y - at.y + (fromTop ? 0 : (look.height - box.height / scale) / 2);
  const x = box.x - at.x - left * scale;
  const y = box.y - at.y - top * scale;
  const cut = [
    top + (seen.y - box.y) / scale,
    at.width - left - (seen.x + seen.width - box.x) / scale,
    at.height - top - (seen.y + seen.height - box.y) / scale,
    left + (seen.x - box.x) / scale,
  ];
  const px = (values: readonly number[]) => values.map((value) => `${Math.round(value * 100) / 100}px`).join(" ");
  return { x, y, scale, transform: `translate(${px([x])}, ${px([y])}) scale(${scale})`, clipPath: `inset(${px(cut)} round ${px(radii.map((radius) => radius / scale))})` };
}

function cornersOf(el: Element): number[] {
  const look = getComputedStyle(el);
  return [look.borderTopLeftRadius, look.borderTopRightRadius, look.borderBottomRightRadius, look.borderBottomLeftRadius].map(parseFloat);
}

/** The edge that a surface draws around itself. */
const EDGE_PX = 1;

const wholly = (el: Element) => `inset(${-EDGE_PX}px round ${cornersOf(el).map((radius) => `${radius + EDGE_PX}px`).join(" ")})`;

function overlap(a: Box, b: Box): Box | null {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const width = Math.min(a.x + a.width, b.x + b.width) - x;
  const height = Math.min(a.y + a.height, b.y + b.height) - y;
  return width > 0 && height > 0 ? { x, y, width, height } : null;
}

/** The part of a surface that shows the file: all of it, or the pages that lie on it. */
function lookOf(surface: HTMLElement): Box {
  const at = surface.getBoundingClientRect();
  const pages = [...surface.querySelectorAll("[data-page]")].flatMap((page) => overlap(page.getBoundingClientRect(), at) ?? []);
  if (!pages.length) return at;
  const [x, y] = [Math.min(...pages.map((page) => page.x)), Math.min(...pages.map((page) => page.y))];
  return { x, y, width: Math.max(...pages.map((page) => page.x + page.width)) - x, height: Math.max(...pages.map((page) => page.y + page.height)) - y };
}

interface Place {
  /** Nothing when it is not in the chat. */
  readonly origin: HTMLElement | null;
  readonly box: Box;
  readonly shape: Shape;
}

/** Where the file is in the chat, unless it has scrolled away. */
function standsAt(origin: HTMLElement | null): Place | null {
  const box = origin?.isConnected && origin.getClientRects()[0];
  if (!box) return null;
  const seen = overlap(box, origin.closest(".conversation-scroll")?.getBoundingClientRect() ?? box);
  return seen && { origin, box, shape: { seen, radii: cornersOf(origin), fromTop: !origin.matches(".thumb") } };
}

/** A link only names its file, so nothing of it looks like the surface that comes out of it. */
const isShown = ({ origin }: Place) => origin?.matches("[data-file]");

/** What the chat draws over the file's own look: a card's words, a film's play mark and `frame`. */
function coverOf({ origin, box }: Place, frame?: string): HTMLElement {
  const cover = origin!.cloneNode(true) as HTMLElement;
  cover.removeAttribute("data-away");
  cover.inert = true;
  cover.classList.add("viewer-cover");
  Object.assign(cover.style, { left: `${box.x}px`, top: `${box.y}px`, width: `${box.width}px`, height: `${box.height}px` });
  for (const picture of cover.querySelectorAll("img, video")) {
    if (!frame) picture.remove();
    else picture.replaceWith(Object.assign(document.createElement("img"), { src: frame }));
  }
  return cover;
}

const ended = (animation: Animation | undefined): Promise<unknown> => animation?.finished.catch(() => {}) ?? Promise.resolve();

/** Lets a file grow out of its place in the chat into the preview, and shrink back into it. */
export class PreviewMotion {
  private surface: HTMLElement | null = null;
  /** Where the surface was when it went, and where the one before it was. */
  private left: Box | null = null;
  private before: Box | null = null;
  private playing: (Animation | undefined)[] = [];
  private cover: HTMLElement | null = null;

  /** Brings `surface` on screen: out of `origin`, out of the surface that it `follows`, or from the side when the owner went `by` files on. */
  enter(surface: HTMLElement, { origin, follows, by }: { origin: HTMLElement | null; follows: boolean; by: number | undefined }, done: () => void): () => void {
    this.stop();
    if (surface !== this.surface) this.before = this.left;
    this.surface = surface;
    const place = follows ? this.before && { origin: null, box: this.before, shape: { seen: this.before, radii: cornersOf(surface), fromTop: false } } : by === undefined ? standsAt(origin) : null;
    if (stillness()) done();
    else this.bring(surface, place, by)?.finished.then(() => {
      this.stop();
      done();
    }, () => {});
    return () => {
      this.left = surface.getBoundingClientRect();
      this.stop();
    };
  }

  private bring(surface: HTMLElement, place: Place | null, by = 0): Animation | undefined {
    if (!place) return this.play(surface, [{ opacity: 0, transform: by ? `translate(${by * STEP_PX}px, 0px)` : "scale(0.97)" }, { opacity: 1, transform: "none" }], FADE_MS);
    const at = surface.getBoundingClientRect();
    const from = likeness(at, lookOf(surface), place.box, place.shape);
    if (isShown(place)) {
      const cover = this.coverUp(surface, place);
      this.play(cover, [{ transform: "none", opacity: 1 }, { opacity: 0, offset: 0.4 }, { transform: carried(at, place.box, from), opacity: 0 }], GROW_MS);
    }
    return this.play(surface, [{ transform: from.transform, clipPath: from.clipPath, opacity: isShown(place) ? 1 : 0 }, { opacity: 1, offset: 0.3 }, { transform: "none", clipPath: wholly(surface), opacity: 1 }], GROW_MS);
  }

  /** Puts the surface back into `origin`, from wherever it is now. `frame` is the picture that the chat shows of a film. */
  async leave(origin: HTMLElement | null, frame?: string): Promise<void> {
    const { surface } = this;
    if (!surface || stillness()) return;
    const { transform, clipPath, opacity } = getComputedStyle(surface);
    this.stop();
    surface.style.transform = "";
    const place = standsAt(origin);
    if (!place) return void await ended(this.play(surface, [{ transform, opacity }, { transform: "scale(0.97)", opacity: 0 }], FADE_MS));
    const at = surface.getBoundingClientRect();
    const to = likeness(at, lookOf(surface), place.box, place.shape);
    if (isShown(place)) {
      const cover = this.coverUp(surface, place, frame);
      this.play(cover, [{ transform: carried(at, place.box, to), opacity: 0 }, { opacity: 0, offset: 0.35 }, { opacity: 1, offset: 0.7 }, { transform: "none", opacity: 1 }], SHRINK_MS);
    }
    const looksAlike = !place.shape.fromTop;
    await ended(this.play(surface, [{ transform, clipPath: clipPath === "none" ? wholly(surface) : clipPath, opacity }, { opacity: 1, offset: 0.5 }, { opacity: looksAlike ? 1 : 0, offset: 0.85 }, { transform: to.transform, clipPath: to.clipPath, opacity: looksAlike ? 1 : 0 }], SHRINK_MS));
  }

  /** Holds the surface under a finger, a little smaller the further it is pulled. */
  drag(x: number, y: number, scale: number): void {
    if (!this.surface || this.playing.length) return;
    const { offsetWidth: width, offsetHeight: height } = this.surface;
    this.surface.style.transform = `translate(${x + width * (1 - scale) / 2}px, ${y + height * (1 - scale) / 2}px) scale(${scale})`;
  }

  /** Lets go of a surface that stays: it glides back. */
  release(): void {
    const { surface } = this;
    if (!surface?.style.transform) return;
    const { transform } = surface.style;
    surface.style.transform = "";
    void ended(this.play(surface, [{ transform }, { transform: "none" }], RETURN_MS)).then(() => {
      if (surface === this.surface) this.stop();
    });
  }

  private coverUp(surface: HTMLElement, place: Place, frame?: string): HTMLElement {
    this.cover = coverOf(place, frame);
    surface.closest("dialog")!.append(this.cover);
    return this.cover;
  }

  private play(el: HTMLElement, frames: Keyframe[], duration: number): Animation | undefined {
    const animation = move(el, frames, duration, { curve: "sheet", fill: "both" });
    this.playing.push(animation);
    return animation;
  }

  private stop(): void {
    for (const animation of this.playing) animation?.cancel();
    this.playing = [];
    this.cover?.remove();
    this.cover = null;
  }
}

/** Where what lies at `box` is once a surface that was drawn like it is at `at`, as if it were painted on it. */
function carried(at: Box, box: Box, like: Likeness): string {
  const scale = 1 / like.scale;
  return `translate(${at.x - box.x + (box.x - at.x - like.x) * scale}px, ${at.y - box.y + (box.y - at.y - like.y) * scale}px) scale(${scale})`;
}
