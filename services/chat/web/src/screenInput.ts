// What the owner does to a bot's screen, made into what a mouse and a keyboard would do there. noVNC takes a mouse and
// keys as they are. This adds what it lacks: text from an input method, pastes, a Mac's Command, and fingers.
import type RFB from "@novnc/novnc";
import { Finger, HOLD_MS, type Move, type Pair, type Point, typing } from "./screenMoves";

/** Stays in the text box, so that a phone's keyboard has something to delete. */
const HELD = "\u200b";

const BACKSPACE = 0xff08;
const CONTROL = 0xffe3;

const mac = /Mac|iPhone|iPad/.test(navigator.platform);

/** An input method has the key, or a dead key waits for its letter: what comes of it arrives as text. */
const composes = (e: KeyboardEvent) => e.isComposing || e.keyCode === 229 || e.key === "Dead" || e.key === "Process" || e.key === "Unidentified";

/** Types on the screen what `box`, an unseen text box with the focus, is given. */
export function typeInto(box: HTMLTextAreaElement, rfb: RFB, canvas: HTMLElement, send: (text: string) => void, onCompose: (text: string | null) => void): () => void {
  let composing = false;
  let control = false;
  box.value = HELD;

  function type(text: string) {
    const what = typing(text);
    // A held Control, as in the shortcut that pastes, would turn the text into shortcuts.
    if (control) rfb.sendKey(CONTROL, "ControlLeft", false);
    if ("text" in what) send(what.text);
    else for (const key of what.keys) rfb.sendKey(key, "");
    if (control) rfb.sendKey(CONTROL, "ControlLeft", true);
  }
  function drain() {
    if (composing || box.value === HELD) return;
    const { value } = box;
    box.value = HELD;
    if (value === "") rfb.sendKey(BACKSPACE, "Backspace");
    else type(value.replaceAll(HELD, ""));
  }

  const on = {
    keydown(e: KeyboardEvent) {
      if (composes(e)) return;
      const command = mac ? e.metaKey : e.ctrlKey;
      if (command && e.key.toLowerCase() === "v") return;
      if (relay(e)) e.preventDefault();
    },
    keyup(e: KeyboardEvent) {
      if (!composes(e) && relay(e)) e.preventDefault();
    },
    paste(e: ClipboardEvent) {
      e.preventDefault();
      type(e.clipboardData?.getData("text/plain") ?? "");
    },
    input: drain,
    compositionstart() {
      composing = true;
      onCompose("");
    },
    compositionupdate(e: CompositionEvent) {
      onCompose(e.data);
    },
    // Safari puts the final text in the box only after this.
    compositionend() {
      composing = false;
      onCompose(null);
      setTimeout(drain);
    },
    blur: release,
  };

  /** Keys still held would repeat there for ever. noVNC lets go of them when the window loses the focus. */
  function release() {
    composing = false;
    control = false;
    onCompose(null);
    window.dispatchEvent(new Event("blur"));
  }

  /** noVNC knows every browser's keys, but listens on its canvas, which has no input method. */
  function relay(e: KeyboardEvent): boolean {
    const command = mac && e.key === "Meta";
    if (command || e.key === "Control") control = e.type === "keydown";
    return !canvas.dispatchEvent(
      new KeyboardEvent(e.type, {
        key: command ? "Control" : e.key,
        code: command ? "ControlLeft" : e.code,
        location: command ? KeyboardEvent.DOM_KEY_LOCATION_LEFT : e.location,
        repeat: e.repeat,
        ctrlKey: e.ctrlKey,
        shiftKey: e.shiftKey,
        altKey: e.altKey,
        metaKey: e.metaKey && !command,
        modifierCapsLock: e.getModifierState("CapsLock"),
        modifierNumLock: e.getModifierState("NumLock"),
        modifierAltGraph: e.getModifierState("AltGraph"),
        cancelable: true,
      }),
    );
  }

  for (const [name, listener] of Object.entries(on)) box.addEventListener(name, listener as EventListener);
  return () => {
    release();
    for (const [name, listener] of Object.entries(on)) box.removeEventListener(name, listener as EventListener);
  };
}

/** How much of the page one notch of a wheel scrolls in Chrome, and how much of a wheel's turn noVNC takes for one. */
const [NOTCH_PX, NOTCH_WHEEL] = [120, 50];
const CLICK_MS = 60;

const pointOf = (touch: Touch): Point => ({ x: touch.clientX, y: touch.clientY });

/** Tells how two fingers on `area` move, from one moment to the next. */
export function pinchOn(area: HTMLElement, moved: (was: Pair, now: Pair) => void): () => void {
  let was: Pair | null = null;
  const follow = (e: TouchEvent) => {
    const [first, second] = e.touches;
    const now: Pair | null = first && second ? [pointOf(first), pointOf(second)] : null;
    if (was && now && e.type === "touchmove") moved(was, now);
    was = now;
  };
  const names = ["touchstart", "touchmove", "touchend", "touchcancel"] as const;
  for (const name of names) area.addEventListener(name, follow, { capture: true, passive: true });
  return () => {
    for (const name of names) area.removeEventListener(name, follow, { capture: true });
  };
}

/** Lets a finger on `area` act as the mouse of the screen shown in `canvas`. Two fingers zoom instead. */
export function touchOn(area: HTMLElement, canvas: HTMLElement, onTap: (at: Point) => void): () => void {
  let finger: Finger | null = null;
  let holding: ReturnType<typeof setTimeout> | undefined;
  let buttons = 0;

  function act(moves: Move[]) {
    // noVNC measures from the canvas's corner, and does not know that the view is zoomed.
    const shown = canvas.getBoundingClientRect();
    const zoom = shown.width / canvas.clientWidth || 1;
    for (const move of moves) {
      const at = { clientX: shown.left + (move.at.x - shown.left) / zoom, clientY: shown.top + (move.at.y - shown.top) / zoom };
      if (move.do === "wheel") {
        const scale = shown.width / (canvas as HTMLCanvasElement).width || 1;
        canvas.dispatchEvent(new WheelEvent("wheel", { ...at, deltaY: (move.by / scale / NOTCH_PX) * NOTCH_WHEEL, cancelable: true }));
        continue;
      }
      // From press to release noVNC takes the mouse from the whole page.
      const target = buttons ? window : canvas;
      if (move.do !== "move") buttons = move.do === "down" ? 1 : 0;
      target.dispatchEvent(new MouseEvent(`mouse${move.do}`, { ...at, buttons, cancelable: true }));
    }
  }
  function drop(moves: Move[]) {
    clearTimeout(holding);
    finger = null;
    act(moves);
  }

  const on = {
    touchstart(e: TouchEvent) {
      e.stopPropagation();
      if (e.touches.length > 1) return finger ? drop(finger.leave()) : undefined;
      const started = new Finger(pointOf(e.touches[0]!));
      finger = started;
      holding = setTimeout(() => act(started.hold()), HOLD_MS);
    },
    touchmove(e: TouchEvent) {
      e.stopPropagation();
      if (!finger || e.touches.length > 1) return;
      const moves = finger.to(pointOf(e.touches[0]!));
      if (moves.length) clearTimeout(holding);
      act(moves);
    },
    touchend(e: TouchEvent) {
      e.stopPropagation();
      // The browser would click once more on its own.
      if (e.cancelable) e.preventDefault();
      if (!finger) return;
      const moves = finger.lift();
      const click = moves.length === 3;
      drop(click ? moves.slice(0, 2) : moves);
      if (!click) return;
      onTap(moves[0]!.at);
      setTimeout(() => act(moves.slice(2)), CLICK_MS);
    },
    touchcancel(e: TouchEvent) {
      e.stopPropagation();
      if (finger) drop(finger.leave());
    },
  };
  for (const [name, listener] of Object.entries(on)) area.addEventListener(name, listener as EventListener, { capture: true, passive: false });
  return () => {
    if (finger) drop(finger.leave());
    for (const [name, listener] of Object.entries(on)) area.removeEventListener(name, listener as EventListener, { capture: true });
  };
}
