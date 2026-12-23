import { move } from "./ui/motion";

/** Where the New bot dialog shows the face its bot will have. */
export const NEW_FACE = "data-new-face";

/** Takes the new bot's face out of its dialog, before the dialog closes. */
export function liftFace(): DOMRect | null {
  const face = document.querySelector<Element>(`[${NEW_FACE}] [data-face]`);
  if (!face) return null;
  const from = face.getBoundingClientRect();
  const drawn = face.closest<SVGElement>("svg > g") ?? (face as HTMLElement);
  drawn.style.visibility = "hidden";
  return from;
}

/** Carries the face to the bot's row in the sidebar, so the stone the owner made and the one in the list are one. */
export function landFace(from: DOMRect, bot: string): void {
  const slot = document.querySelector(`[data-bot-face="${CSS.escape(bot)}"]`);
  const row = slot?.closest("button");
  const art = slot?.firstElementChild;
  if (!slot || !row || !art?.checkVisibility()) return;
  row.scrollIntoView({ block: "nearest" });

  const face = art.matches("[data-face]") ? art : art.querySelector("[data-face]")!;
  const box = art.getBoundingClientRect();
  const to = face.getBoundingClientRect();
  const scale = from.width / to.width;
  const x = from.left - box.left - scale * (to.left - box.left);
  const y = from.top - box.top - scale * (to.top - box.top);

  const flying = document.createElement("div");
  flying.setAttribute("aria-hidden", "true");
  Object.assign(flying.style, { position: "fixed", zIndex: "60", pointerEvents: "none", transformOrigin: "0 0", left: `${box.left}px`, top: `${box.top}px`, width: `${box.width}px`, height: `${box.height}px` });
  const copy = art.cloneNode(true) as Element;
  flying.append(copy);
  document.body.append(flying);
  const flight = move(flying, [{ translate: `${x}px ${y}px`, scale }, { translate: "0 0", scale: 1 }], 520, { curve: "in-out" });
  if (!flight) return flying.remove();

  if (copy.getAttribute("data-eyes") === "shut") {
    copy.removeAttribute("data-eyes");
    copy.getBoundingClientRect();
    copy.setAttribute("data-eyes", "shut");
  }
  move(art, [{ opacity: 0 }, { opacity: 0 }], 520);
  for (const part of [...slot.children, ...row.children]) {
    if (part !== art && part !== slot) move(part, [{ opacity: 0 }, { opacity: 1 }], 240, { delay: 320, fill: "backwards" });
  }
  void flight.finished.finally(() => flying.remove());
}
