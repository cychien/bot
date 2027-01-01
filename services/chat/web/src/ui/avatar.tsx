import { Camera01Icon, Cancel01Icon, Refresh04Icon } from "@hugeicons/core-free-icons";
import { type ChangeEvent, useRef, useState } from "react";
import { resizeImage } from "../image";
import { cx } from "./cx";
import { Icon } from "./icon";
import { RiverStone, type StoneProps } from "./riverStone";

export function BotFace({ image, variant = "icon", ...stone }: Omit<StoneProps, "variant"> & { readonly image: string | null; readonly variant?: StoneProps["variant"] }) {
  const [broken, setBroken] = useState<string | null>(null);
  if (image && image !== broken) {
    return (
      <img
        data-face
        src={image}
        alt=""
        draggable={false}
        onError={() => setBroken(image)}
        className={cx("block object-cover outline-1 -outline-offset-1 outline-[rgb(28_28_28/0.08)]", variant === "illustration" ? "size-14 rounded-[14px]" : "size-full rounded-[inherit]")}
      />
    );
  }
  return <RiverStone variant={variant} {...stone} />;
}

const BADGE =
  "absolute m-0 grid cursor-pointer place-items-center rounded-full border-0 bg-white p-0 text-ink-2 shadow-[0_0_0_1px_var(--color-line),0_1px_2px_rgb(28_28_28/0.08)] outline-none hover:text-ink focus-visible:shadow-focus disabled:cursor-default";

export function AvatarPicker({
  seed,
  image,
  disabled = false,
  onChange,
  onProblem,
  onDraw,
  className,
}: {
  readonly seed: string;
  readonly image: string | null;
  readonly disabled?: boolean;
  readonly onChange: (image: string | null) => void;
  readonly onProblem: (problem: string | null) => void;
  /** Draws another look at random. */
  readonly onDraw?: () => void;
  readonly className?: string;
}) {
  const input = useRef<HTMLInputElement>(null);

  async function pick(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    try {
      onChange(await resizeImage(file, 256));
      onProblem(null);
    } catch (error) {
      onProblem(error instanceof Error ? error.message : "Could not read this image.");
    }
  }

  const choose = () => input.current?.click();
  const draws = onDraw && !image;
  const label = draws ? "Shuffle" : image ? "Change picture" : "Add a picture";

  return (
    <div className={cx("relative size-14 shrink-0", className)}>
      <button
        type="button"
        aria-label={label}
        title={label}
        disabled={disabled}
        onClick={draws ? onDraw : choose}
        className={cx(
          "group peer m-0 grid size-full cursor-pointer place-items-center rounded-xl border-0 p-0 font-sans text-20 font-semibold text-ink-2 outline-none focus-visible:shadow-focus disabled:cursor-default",
          image ? "bg-subtle" : "bg-transparent",
          draws && "avatar-draws",
        )}
      >
        <BotFace seed={seed} image={image} />
        {(image || draws) && (
          <span aria-hidden="true" className={cx("absolute inset-0 grid place-items-center rounded-[inherit] text-white opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100 group-disabled:hidden", image ? "bg-ink/40" : "drop-shadow-[0_0_2px_rgb(28_28_28/0.35)]")}>
            <Icon icon={image ? Camera01Icon : Refresh04Icon} size={20} />
          </span>
        )}
      </button>
      {image ? (
        <button type="button" aria-label="Remove picture" title="Remove picture" disabled={disabled} onClick={() => onChange(null)} className={cx(BADGE, "-top-1.25 -right-1.25 size-4.5 after:absolute after:-inset-0.75")}>
          <Icon icon={Cancel01Icon} size={12} strokeWidth={2} />
        </button>
      ) : draws ? (
        <>
          <button type="button" aria-label="Add a picture" title="Add a picture" disabled={disabled} onClick={choose} className={cx(BADGE, "-right-1 -bottom-1 size-5.5 after:absolute after:-inset-1")}>
            <Icon icon={Camera01Icon} size={12} />
          </button>
          <span aria-hidden="true" className={cx(BADGE, "pointer-events-none -top-2 -right-2 size-4.5 [@media(hover:hover)]:hidden")}>
            <Icon icon={Refresh04Icon} size={12} />
          </span>
        </>
      ) : (
        <span aria-hidden="true" className={cx(BADGE, "pointer-events-none -right-1 -bottom-1 size-5.5 peer-enabled:peer-hover:text-ink")}>
          <Icon icon={Camera01Icon} size={12} />
        </span>
      )}
      <input ref={input} type="file" accept="image/png,image/jpeg,image/webp,image/gif,image/svg+xml" tabIndex={-1} className="hidden" onChange={(event) => void pick(event)} />
    </div>
  );
}
