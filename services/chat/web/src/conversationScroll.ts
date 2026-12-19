interface ScrollBox {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

export function atBottom(box: ScrollBox) {
  return box.scrollHeight - box.clientHeight - box.scrollTop <= 1;
}

export class ConversationScroll {
  following = true;
  private top = 0;
  private bottom = 0;

  measure(box: ScrollBox) {
    this.bottom = Math.max(0, box.scrollHeight - box.clientHeight);
    this.top = Math.max(0, Math.min(box.scrollTop, this.bottom));
  }

  scrolled(box: ScrollBox) {
    // The next line can grow between scrolling to the bottom and receiving the scroll event.
    const reachedEnd = box.scrollTop > this.top && this.bottom > 0 && box.scrollTop >= this.bottom - 1;
    if (atBottom(box) || reachedEnd) this.following = true;
    else if (box.scrollTop < this.top) this.following = false;
    this.measure(box);
  }
}
