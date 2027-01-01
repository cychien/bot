import buildingUrl from "../assets/bucky-building.webp";
import foundUrl from "../assets/bucky-found.webp";
import helloUrl from "../assets/bucky-hello.webp";
import markUrl from "../assets/bucky-mark.webp";
import wordmarkUrl from "../assets/bucky-wordmark.svg";
import { cx } from "./cx";

const MARK_ASPECT = 336 / 320;
const POSES = {
  building: { url: buildingUrl, aspect: 591 / 560 },
  hello: { url: helloUrl, aspect: 531 / 560 },
  found: { url: foundUrl, aspect: 492 / 560 },
};

/** Bucky's mark. index.html preloads the same file, so it arrives with the entry script and paints in the first frame. */
export function BuckyMark({ size, className }: { readonly size: number; readonly className?: string | undefined }) {
  return <img src={markUrl} alt="" width={size} height={Math.round(size * MARK_ASPECT)} decoding="async" draggable={false} className={cx("block shrink-0 select-none", className)} />;
}

/** The whole of Bucky, wherever there is room for more than the mark: building with the bots, waving hello, or with a first bot just found. */
export function Bucky({ pose, height, className }: { readonly pose: keyof typeof POSES; readonly height: number; readonly className?: string | undefined }) {
  const { url, aspect } = POSES[pose];
  return <img src={url} alt="" width={Math.round(height * aspect)} height={height} decoding="async" draggable={false} className={cx("block shrink-0 select-none", className)} />;
}

/** Fetch the welcome art before the page that shows it renders, so it paints with the page rather than after it. */
export function warmWelcome(): void {
  new Image().src = foundUrl;
}

export function Lockup({ size = 22 }: { readonly size?: number }) {
  return (
    <span className="flex items-center gap-[0.36em]" style={{ fontSize: size }}>
      <BuckyMark size={size} />
      <img src={wordmarkUrl} alt="Bucky" width={size * 2} height={Math.round((size * 2 * 14) / 44)} draggable={false} className="block translate-y-px select-none" />
    </span>
  );
}
