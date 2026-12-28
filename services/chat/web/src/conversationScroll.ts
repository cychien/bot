interface ScrollBox {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

interface Layout {
  readonly content: number;
  readonly view: number;
}

export function atBottom(box: ScrollBox) {
  return box.scrollHeight - box.clientHeight - box.scrollTop <= 1;
}

/** Safari on a phone may tell of an end that the chat had this long ago, of the content or of the view. */
const LINGERS_MS = 1_000;
/** A scroll up is the owner's this soon after they pulled the chat that way. */
const PULLS_MS = 500;

export class ConversationScroll {
  following = true;
  private top = 0;
  private layout: Layout = { content: 0, view: 0 };
  private passed: (Layout & { readonly at: number })[] = [];
  private pulledAt = -Infinity;

  /** With `lingers`, a scroll event may tell of an end that has passed, as in Safari on a phone. */
  constructor(private readonly lingers = false) {}

  /** The owner's finger or wheel moves the chat towards what came before. */
  pulledBack(now = performance.now()) {
    this.pulledAt = now;
  }

  measure(box: ScrollBox, now = performance.now()) {
    const { content, view } = this.layout;
    if (view && (box.scrollHeight !== content || box.clientHeight !== view)) {
      this.passed = [...this.passed.filter(({ at }) => now - at < LINGERS_MS), { content, view, at: now }];
    }
    this.layout = { content: box.scrollHeight, view: box.clientHeight };
    this.top = Math.max(0, Math.min(box.scrollTop, this.bottom));
  }

  scrolled(box: ScrollBox, now = performance.now()) {
    // The next line can grow between scrolling to the bottom and receiving the scroll event.
    const reachedEnd = box.scrollTop > this.top && this.bottom > 0 && box.scrollTop >= this.bottom - 1;
    const wentUp = box.scrollTop < this.top;
    this.measure(box, now);
    if (atBottom(box) || reachedEnd) this.following = true;
    else if (wentUp && this.byOwner(box.scrollTop, now)) this.following = false;
  }

  private get bottom() {
    return Math.max(0, this.layout.content - this.layout.view);
  }

  private byOwner(top: number, now: number) {
    if (!this.lingers || now - this.pulledAt < PULLS_MS) return true;
    const recent = [this.layout, ...this.passed.filter(({ at }) => now - at < LINGERS_MS)];
    const firstEnd = Math.min(...recent.map(({ content }) => content)) - Math.max(...recent.map(({ view }) => view));
    return top < firstEnd - 1;
  }
}
