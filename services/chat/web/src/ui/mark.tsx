import heroUrl from "../assets/bucky-hero.webp";
import markUrl from "../assets/bucky-mark.webp";
import wordmarkUrl from "../assets/bucky-wordmark.svg";
import { cx } from "./cx";

const MARK_ASPECT = 336 / 320;
const HERO_ASPECT = 315 / 320;

/** Bucky's mark. index.html preloads the same file, so it arrives with the entry script and paints in the first frame. */
export function BuckyMark({ size, className }: { readonly size: number; readonly className?: string | undefined }) {
  return <img src={markUrl} alt="" width={size} height={Math.round(size * MARK_ASPECT)} decoding="async" draggable={false} className={cx("block shrink-0 select-none", className)} />;
}

/** Bucky at work, for the welcome page. It sits inline, on the text baseline, as the design draws it. */
export function BuckyHero({ size, className }: { readonly size: number; readonly className?: string | undefined }) {
  return <img src={heroUrl} alt="" width={size} height={Math.round(size * HERO_ASPECT)} decoding="async" draggable={false} className={cx("select-none", className)} />;
}

/** Fetch the welcome art before the page that shows it renders, so it paints with the page rather than after it. */
export function warmHero(): void {
  new Image().src = heroUrl;
}

export function Lockup() {
  return (
    <span className="flex items-center gap-2">
      <BuckyMark size={22} />
      <img src={wordmarkUrl} alt="Bucky" width={44} height={14} draggable={false} className="block translate-y-px select-none" />
    </span>
  );
}
