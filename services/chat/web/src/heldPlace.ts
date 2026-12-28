/** Where a landmark stood in the layout and at the scroll it was last seen in. */
interface Place {
  readonly el: Element;
  /** Its distance from the top of the view. */
  readonly top: number;
  /** Its distance from the start of the chat, which only the layout changes. */
  readonly depth: number;
  readonly scrollTop: number;
  readonly width: number;
  readonly height: number;
}

/** What marks the place in `within`: the first thing that begins on screen, or else the innermost that runs through it. What is `data-fleeting` marks none. */
function landmark(within: Element, view: { top: number; bottom: number }): Element | null {
  let through: Element | null = null;
  for (const el of within.children) {
    const { top, bottom } = el.getBoundingClientRect();
    if (bottom <= view.top || el.hasAttribute("data-fleeting")) continue;
    if (top >= view.bottom) break;
    const found = top >= view.top ? el : landmark(el, view) ?? el;
    if (found.getBoundingClientRect().top >= view.top) return found;
    through = found;
  }
  return through;
}

function see(box: HTMLElement, el: Element): Place {
  const top = el.getBoundingClientRect().top - box.getBoundingClientRect().top;
  const { scrollTop, clientWidth: width, scrollHeight: height } = box;
  return { el, top, depth: top + scrollTop, scrollTop, width, height };
}

const apart = (a: number, b: number) => Math.abs(a - b) >= 1;

/** A chat that scrolled this recently still glides. */
const GLIDES_MS = 150;

/**
 * Keeps what the owner reads where it is while the layout around it changes: a phone is turned, earlier messages come in
 * above, a picture gets its size. Safari does not do it by itself.
 */
export class HeldPlace {
  private held: Place | null = null;
  private scrolledAt = -Infinity;

  /** Takes what is on screen now as the place. */
  take(box: HTMLElement) {
    const el = landmark(box.firstElementChild!, box.getBoundingClientRect());
    this.held = el && see(box, el);
  }

  release() {
    this.held = null;
  }

  /** Called for every scroll. One that a new layout made is not the owner's, and `restore` is about to undo it. */
  scrolled(box: HTMLElement, now = performance.now()) {
    const { held } = this;
    if (held && (box.clientWidth !== held.width || box.scrollHeight !== held.height)) return;
    if (held && !apart(box.scrollTop, held.scrollTop)) return;
    this.scrolledAt = now;
    this.take(box);
  }

  /** Called for every new layout. */
  restore(box: HTMLElement, now = performance.now()) {
    const { held } = this;
    if (!held?.el.isConnected) return this.take(box);
    const seen = see(box, held.el);
    const off = seen.top - held.top;
    const turned = seen.width !== held.width;
    const shifted = apart(seen.depth, held.depth);
    // Safari ends a glide once the scroll is set, so a gliding chat may move a little, but not by a whole screen.
    const glides = now - this.scrolledAt < GLIDES_MS && Math.abs(off) < box.clientHeight;
    if (!turned && (shifted ? glides : apart(seen.scrollTop, held.scrollTop))) return this.take(box);
    if ((turned || shifted) && apart(off, 0)) box.scrollTop += off;
    this.held = { ...seen, top: held.top, scrollTop: box.scrollTop };
  }
}
