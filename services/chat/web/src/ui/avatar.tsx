import { Camera01Icon, Cancel01Icon } from "@hugeicons/core-free-icons";
import { type ChangeEvent, useRef, useState } from "react";
import { resizeImage } from "../image";
import type { StoneLife } from "../stoneLife";
import { cx } from "./cx";
import { Icon } from "./icon";
import { RiverStone, type StoneVariant } from "./riverStone";

export function BotFace({ seed, image, variant = "icon", life }: { readonly seed: string; readonly image: string | null; readonly variant?: StoneVariant; readonly life?: StoneLife | undefined }) {
  const [broken, setBroken] = useState<string | null>(null);
  if (image && image !== broken) {
    return (
      <img
        data-face
        src={image}
        alt=""
        draggable={false}
        onError={() => setBroken(image)}
        className={cx("block object-cover outline-1 -outline-offset-1 outline-[rgb(28_25_23/0.08)]", variant === "illustration" ? "size-14 rounded-[14px]" : "size-full rounded-[inherit]")}
      />
    );
  }
  return <RiverStone seed={seed} variant={variant} life={life} />;
}

export function AvatarPicker({
  seed,
  image,
  disabled = false,
  onChange,
  onProblem,
  className,
}: {
  readonly seed: string;
  readonly image: string | null;
  readonly disabled?: boolean;
  readonly onChange: (image: string | null) => void;
  readonly onProblem: (problem: string | null) => void;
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

  return (
    <div className={cx("relative size-14 shrink-0", className)}>
      <button
        type="button"
        aria-label={image ? "Change picture" : "Add a picture"}
        title={image ? "Change picture" : "Add a picture"}
        disabled={disabled}
        onClick={() => input.current?.click()}
        className={cx(
          "group peer m-0 grid size-full cursor-pointer place-items-center rounded-xl border-0 p-0 font-sans text-20 font-semibold text-ink-2 outline-none focus-visible:shadow-focus disabled:cursor-default",
          image ? "bg-subtle" : "bg-transparent",
        )}
      >
        <BotFace seed={seed} image={image} />
        {image && (
          <span aria-hidden="true" className="absolute inset-0 grid place-items-center rounded-[inherit] bg-ink/40 text-white opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100 group-disabled:hidden">
            <Icon icon={Camera01Icon} size={20} />
          </span>
        )}
      </button>
      {image ? (
        <button
          type="button"
          aria-label="Remove picture"
          title="Remove picture"
          disabled={disabled}
          onClick={() => onChange(null)}
          className="absolute -top-1.25 -right-1.25 m-0 grid size-4.5 cursor-pointer place-items-center rounded-full border-0 bg-white p-0 text-ink-2 shadow-[0_0_0_1px_var(--color-line),0_1px_2px_rgb(28_25_23/0.08)] outline-none after:absolute after:-inset-0.75 hover:text-ink focus-visible:shadow-focus"
        >
          <Icon icon={Cancel01Icon} size={12} strokeWidth={2} />
        </button>
      ) : (
        <span aria-hidden="true" className="pointer-events-none absolute -right-1 -bottom-1 grid size-5.5 place-items-center rounded-full bg-white text-ink-2 shadow-[0_0_0_1px_var(--color-line),0_1px_2px_rgb(28_25_23/0.08)] peer-enabled:peer-hover:text-ink">
          <Icon icon={Camera01Icon} size={12} />
        </span>
      )}
      <input ref={input} type="file" accept="image/png,image/jpeg,image/webp,image/gif,image/svg+xml" tabIndex={-1} className="hidden" onChange={(event) => void pick(event)} />
    </div>
  );
}
