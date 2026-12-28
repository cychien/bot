interface ScrollBox {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

export function atBottom(box: ScrollBox) {
  return box.scrollHeight - box.clientHeight - box.scrollTop <= 1;
}

/** For some frames after the box changes its height, Safari still puts the end where it was before. */
const SETTLES_MS = 300;

export class ConversationScroll {
  following = true;
  private top = 0;
  private bottom = 0;
  private height = 0;
  private settlesAt = 0;

  measure(box: ScrollBox, now = performance.now()) {
    if (this.height && box.clientHeight !== this.height) this.settlesAt = now + SETTLES_MS;
    this.height = box.clientHeight;
    this.bottom = Math.max(0, box.scrollHeight - box.clientHeight);
    this.top = Math.max(0, Math.min(box.scrollTop, this.bottom));
  }

  scrolled(box: ScrollBox, now = performance.now()) {
    // The next line can grow between scrolling to the bottom and receiving the scroll event.
    const reachedEnd = box.scrollTop > this.top && this.bottom > 0 && box.scrollTop >= this.bottom - 1;
    const wentUp = box.scrollTop < this.top;
    this.measure(box, now);
    if (atBottom(box) || reachedEnd) this.following = true;
    else if (wentUp && now >= this.settlesAt) this.following = false;
  }
}
