import { isTouch } from "./ui/media";

const FIELD = "textarea, [contenteditable=true], input:not([type=file], [type=checkbox], [type=radio])";
/** How far a finger drifts and still taps, and how long it rests before it selects instead. */
const TAP_PX = 10;
const TAP_MS = 400;
const REST_MS = 90;
/** How long the page takes to make room for the keyboard, as app.css has it. */
const RIDE_MS = 400;
const FIELD_GAP = 16;

/** Holds the page still under a finger, as an app does: it never zooms, and never scrolls away for the keyboard. */
export function holdStill(): void {
  if (!isTouch()) return;
  // Safari lets a tab be pinched whatever its viewport and touch-action say.
  document.addEventListener("gesturestart", (event) => event.preventDefault());
  lightUp();
  if (window.visualViewport) makeRoom(window.visualViewport);
}

/** What a finger presses lights up at once, and in a list only when the finger rests there: most that land scroll it. */
function lightUp(): void {
  let from = { x: 0, y: 0 };
  let waiting: ReturnType<typeof setTimeout> | undefined;
  const press = (on: boolean) => {
    clearTimeout(waiting);
    document.documentElement.toggleAttribute("data-pressing", on);
  };
  document.addEventListener("touchstart", ({ target, touches: [touch] }) => {
    from = { x: touch!.clientX, y: touch!.clientY };
    press(!around(target as Element, (box) => box.scrollHeight > box.clientHeight && scrolls(box)));
    waiting = setTimeout(press, REST_MS, true);
  }, { passive: true });
  document.addEventListener("touchmove", ({ touches: [touch] }) => {
    if (Math.hypot(touch!.clientX - from.x, touch!.clientY - from.y) > TAP_PX) press(false);
  }, { passive: true });
  for (const name of ["touchend", "touchcancel"]) document.addEventListener(name, () => press(false), { passive: true });
}

/**
 * An iPhone's keyboard lies over the page, and Safari scrolls the whole page up to show the field behind it. What holds
 * the field, the page or a sheet over it, gives the keyboard its room instead, `--keyboard`, and moves along with it.
 * Chrome on Android makes the page itself shorter, so there `data-keyboard` is all that tells of a keyboard.
 */
function makeRoom(seen: VisualViewport): void {
  const page = document.documentElement;
  let width = 0;
  let full = 0;
  let room = 0;
  let holder: HTMLElement | null = null;

  function measure() {
    if (page.clientWidth !== width) [width, full] = [page.clientWidth, 0];
    full = Math.max(full, page.clientHeight);
    const shown = Math.round(seen.height * seen.scale);
    const field = document.hasFocus() && shown < full ? document.activeElement : null;
    give(field?.matches(FIELD) ? field.closest<HTMLElement>("body > *") : null, Math.max(0, page.clientHeight - shown));
    if (window.scrollY && page.scrollHeight <= page.clientHeight) window.scrollTo(0, 0);
  }
  function give(next: HTMLElement | null, height: number) {
    if (next === holder && height === room) return;
    if (next !== holder) {
      holder?.style.removeProperty("--keyboard");
      holder?.removeAttribute("data-keyboard");
    }
    [holder, room] = [next, height];
    if (!next) return;
    next.style.setProperty("--keyboard", `${height}px`);
    next.setAttribute("data-keyboard", "");
    keepInSight(document.activeElement);
  }
  for (const name of ["resize", "scroll"]) seen.addEventListener(name, measure);
  document.addEventListener("focusin", measure);
  // Safari reports the room back only once the keyboard has gone, and the page should go along with it. Its own address
  // bar takes the keyboard from a field that keeps the focus: only the window loses it.
  document.addEventListener("focusout", () => { setTimeout(measure); });
  for (const name of ["blur", "focus"]) window.addEventListener(name, measure);

  // Safari leaves the page where it is only for a field that a script gives the focus, so that comes before its own.
  let down: { x: number; y: number; at: number } | null = null;
  document.addEventListener("touchstart", ({ touches: [touch, other], timeStamp }) => {
    down = touch && !other ? { x: touch.clientX, y: touch.clientY, at: timeStamp } : null;
  }, { passive: true });
  document.addEventListener("touchend", ({ target, changedTouches: [touch], timeStamp }) => {
    if (!down || !touch || Math.hypot(touch.clientX - down.x, touch.clientY - down.y) > TAP_PX || timeStamp - down.at > TAP_MS) return;
    const field = (target as Element).closest<HTMLElement>(FIELD);
    if (field !== document.activeElement) field?.focus({ preventScroll: true });
  }, { passive: true });
}

/** Scrolls what holds `field` as its room shrinks, so the keyboard pushes the field up rather than covers it. */
function keepInSight(field: Element | null): void {
  const box = field?.matches(FIELD) ? around(field, scrolls) : null;
  if (!field || !box) return;
  const until = performance.now() + RIDE_MS;
  const follow = () => {
    const [own, view] = [field.getBoundingClientRect(), box.getBoundingClientRect()];
    const [hidden, spare] = [own.bottom + FIELD_GAP - view.bottom, own.top - FIELD_GAP - view.top];
    if (hidden > 0 && spare > 0) box.scrollTop += Math.min(hidden, spare);
    if (performance.now() < until) requestAnimationFrame(follow);
  };
  follow();
}

const scrolls = (box: Element) => /auto|scroll/.test(getComputedStyle(box).overflowY);

function around(el: Element, wanted: (box: Element) => boolean): Element | null {
  for (let box = el.parentElement; box && box !== document.body; box = box.parentElement) if (wanted(box)) return box;
  return null;
}
