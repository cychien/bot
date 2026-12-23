import { move } from "./motion";

const awake = new Set<Element>();
let timer = 0;

export function blink(stone: Element) {
  for (const lid of stone.querySelectorAll(".stone-lid")) {
    move(lid, [{ scale: "1 1" }, { scale: "1 .06", offset: 0.27 }, { scale: "1 .06", offset: 0.4 }, { scale: "1 1" }], 300, { easing: "linear" });
  }
}

export function wink(stone: Element) {
  const held = (open: number, shut: number) => [{ opacity: open }, { opacity: shut, offset: 0.15 }, { opacity: shut, offset: 0.8 }, { opacity: open }];
  const [lid, glad] = [".stone-lid", ".stone-glad"].map((part) => [...stone.querySelectorAll(part)].at(-1));
  if (lid) move(lid, held(1, 0), 620, { easing: "linear" });
  if (glad) move(glad, held(0, 1), 620, { easing: "linear" });
}

function next() {
  timer = window.setTimeout(() => {
    const shown = document.hidden ? [] : [...awake].filter((stone) => stone.checkVisibility());
    const stone = shown[Math.floor(Math.random() * shown.length)];
    if (stone) blink(stone);
    next();
  }, 4000 + Math.random() * 5000);
}

/** Lets `stone` blink now and then. One stone on the page blinks at a time, so a long bot list stays calm. */
export function keepAwake(stone: Element): () => void {
  awake.add(stone);
  if (awake.size === 1) next();
  return () => {
    awake.delete(stone);
    if (!awake.size) window.clearTimeout(timer);
  };
}
