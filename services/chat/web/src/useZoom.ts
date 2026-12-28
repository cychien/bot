import { type PointerEvent, type RefObject, useEffect, useRef, useState } from "react";
import type { Box } from "./previewMotion";
import { closer, dragged, largest, pinched, type Point, rested, scaled, settled, type View, WHOLE } from "./zoom";
import { move } from "./ui/motion";

/** How far a finger drifts and still taps, and how soon and how near a second tap makes a double tap, as iOS has it. */
const TAP_PX = 10;
const TAP_MS = 400;
const AGAIN_MS = 350;
const AGAIN_PX = 40;
/** Two fingers that make the picture this small put it away. */
const AWAY_SCALE = 0.8;
const GLIDE_MS = 300;
/** How long it would keep the speed of the finger that let it go, and how much longer it takes to come to rest. */
const COASTS_MS = 250;
const SLOWS = 4;
const LONGEST_MS = 1_100;
/** A finger that rests this long before it lifts throws nothing. */
const RESTS_MS = 80;

interface Gesture {
  readonly box: Box;
  readonly screen: { width: number; height: number };
  readonly most: number;
  view: View;
  /** Where the fingers were last, between them. */
  at: Point;
  speed: Point;
  movedAt: number;
}

interface Press extends Point {
  readonly at: number;
  /** Whether it comes right after a tap at the same place. */
  readonly again: boolean;
}

const pointOf = ({ clientX: x, clientY: y }: PointerEvent): Point => ({ x, y });
const apart = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
const middle = (a: Point, b: Point): Point => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

/** How the picture is drawn at this moment, also in the middle of a glide, which ends there. */
function caught(image: HTMLElement): View {
  const { a: scale, e: x, f: y } = new DOMMatrix(getComputedStyle(image).transform);
  for (const glide of image.getAnimations()) glide.cancel();
  return { x, y, scale };
}

const transformOf = ({ x, y, scale }: View) => `translate(${x}px, ${y}px) scale(${scale})`;

/** While the picture is whole, one finger is left to `useDragAway`. */
export function useZoom(picture: RefObject<HTMLImageElement | null>, { onTap, onAway }: { onTap: () => void; onAway: () => void }) {
  const [zoomed, setZoomed] = useState(false);
  const fingers = useRef(new Map<number, Point>());
  const gesture = useRef<Gesture | null>(null);
  const pressed = useRef<Press | null>(null);
  const tapped = useRef<(Point & { timer: number }) | null>(null);

  useEffect(() => {
    const image = picture.current!;
    const back = () => {
      gesture.current = null;
      image.style.transform = "";
      setZoomed(false);
    };
    window.addEventListener("resize", back);
    return () => {
      window.removeEventListener("resize", back);
      window.clearTimeout(tapped.current?.timer);
    };
  }, []);

  function begin(at: Point): Gesture {
    const image = picture.current!;
    const view = caught(image);
    image.style.transform = transformOf(view);
    const { x, y, width, height } = image.getBoundingClientRect();
    const box = { x: x - view.x, y: y - view.y, width: width / view.scale, height: height / view.scale };
    const room = image.parentElement!;
    const screen = { width: room.clientWidth, height: room.clientHeight };
    return { box, screen, most: largest(box, screen, { width: image.naturalWidth, height: image.naturalHeight }), view, at, speed: { x: 0, y: 0 }, movedAt: 0 };
  }

  function draw(now: Gesture, view: View) {
    now.view = view;
    picture.current!.style.transform = transformOf(view);
  }

  function glide(now: Gesture, to: View, duration: number) {
    const image = picture.current!;
    const from = now.view;
    draw(now, to);
    if (from.scale !== to.scale || apart(from, to) > 1) move(image, [{ transform: transformOf(from) }, { transform: transformOf(to) }], duration);
    setZoomed(to.scale > 1);
  }

  function letGo(now: Gesture, resting: boolean) {
    const speed = resting ? { x: 0, y: 0 } : now.speed;
    const thrown = { ...now.view, x: now.view.x + speed.x * COASTS_MS, y: now.view.y + speed.y * COASTS_MS };
    const to = rested(thrown, now.box, now.screen, now.most, now.at);
    const pace = Math.hypot(speed.x, speed.y);
    glide(now, to, pace ? Math.min(LONGEST_MS, Math.max(GLIDE_MS, (apart(now.view, to) / pace) * SLOWS)) : GLIDE_MS);
  }

  function tap(press: Press) {
    if (!press.again) {
      const timer = window.setTimeout(() => { tapped.current = null; onTap(); }, AGAIN_MS);
      tapped.current = { x: press.x, y: press.y, timer };
      return;
    }
    const now = begin(press);
    const { box, screen, view } = now;
    glide(now, zoomed ? WHOLE : settled(scaled(view, box, closer(box, screen), press), box, screen), GLIDE_MS);
  }

  function lift(event: PointerEvent, kept: boolean) {
    if (!fingers.current.delete(event.pointerId) || fingers.current.size) return;
    const [now, press] = [gesture.current, pressed.current];
    gesture.current = pressed.current = null;
    if (press && !kept && event.timeStamp - press.at < TAP_MS) return tap(press);
    if (!now) return;
    if (!kept && now.view.scale < AWAY_SCALE) return onAway();
    letGo(now, kept || event.timeStamp - now.movedAt > RESTS_MS);
  }

  return {
    zoomed,
    fingers: {
      onPointerDown(event: PointerEvent) {
        const at = pointOf(event);
        const moving = picture.current!.getAnimations().length > 0;
        fingers.current.set(event.pointerId, at);
        const [first, second] = fingers.current.values();
        const again = tapped.current !== null && apart(at, tapped.current) < AGAIN_PX;
        if (again) {
          window.clearTimeout(tapped.current!.timer);
          tapped.current = null;
        }
        pressed.current = second || moving ? null : { ...at, at: event.timeStamp, again };
        if (second || zoomed) gesture.current = begin(second ? middle(first!, second) : at);
      },
      onPointerMove(event: PointerEvent) {
        const before = fingers.current.get(event.pointerId);
        if (!before) return;
        const at = pointOf(event);
        const other = [...fingers.current].find(([id]) => id !== event.pointerId)?.[1];
        if (pressed.current && apart(pressed.current, at) > TAP_PX) pressed.current = null;
        fingers.current.set(event.pointerId, at);
        if (!gesture.current || pressed.current) return;
        if (picture.current!.getAnimations().length) gesture.current = begin(gesture.current.at);
        const now = gesture.current;
        if (other) {
          const to = middle(at, other);
          draw(now, pinched(now.view, now.box, now.most, apart(at, other) / Math.max(1, apart(before, other)), middle(before, other), to));
          now.at = to;
          return;
        }
        const by = { x: at.x - before.x, y: at.y - before.y };
        const passed = Math.max(1, event.timeStamp - now.movedAt);
        now.speed = now.movedAt ? { x: (now.speed.x + by.x / passed) / 2, y: (now.speed.y + by.y / passed) / 2 } : now.speed;
        now.movedAt = event.timeStamp;
        now.at = at;
        draw(now, dragged(now.view, now.box, now.screen, by));
      },
      onPointerUp: (event: PointerEvent) => lift(event, false),
      onPointerCancel: (event: PointerEvent) => lift(event, true),
    },
  };
}
