import { Camera01Icon, Cancel01Icon, ImageAdd02Icon } from "@hugeicons/core-free-icons";
import { type ChangeEvent, useRef, useState } from "react";
import { resizeImage } from "../image";
import { cx } from "./cx";
import { Icon } from "./icon";

/** What fills a bot's avatar frame: its picture, else (also when the picture cannot load) its initial. */
export function BotFace({ name, image }: { readonly name: string; readonly image: string | null }) {
  const [broken, setBroken] = useState<string | null>(null);
  if (image && image !== broken) {
    return <img src={image} alt="" draggable={false} onError={() => setBroken(image)} className="block size-full rounded-[inherit] object-cover" />;
  }
  return <>{name.trim().slice(0, 1).toUpperCase()}</>;
}

/** A bot's picture to pick: the frame opens the file picker, and the picked image is cropped to a 256px WebP data URL.
 * `image` is a data URL or the saved picture's URL; null shows the initial. */
export function AvatarPicker({
  name,
  image,
  disabled = false,
  onChange,
  onProblem,
  className,
}: {
  readonly name: string;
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
        className="group m-0 grid size-full cursor-pointer place-items-center overflow-hidden rounded-xl border border-solid border-line bg-subtle p-0 font-sans text-20 font-semibold text-ink-2 outline-none focus-visible:shadow-focus disabled:cursor-default"
      >
        {image || name.trim() ? <BotFace name={name} image={image} /> : <Icon icon={ImageAdd02Icon} size={20} className="text-ink-3" />}
        <span aria-hidden="true" className="absolute inset-0 grid place-items-center rounded-[inherit] bg-ink/40 text-white opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100 group-disabled:hidden">
          <Icon icon={Camera01Icon} size={20} />
        </span>
      </button>
      {image ? (
        <button
          type="button"
          aria-label="Remove picture"
          title="Remove picture"
          disabled={disabled}
          onClick={() => onChange(null)}
          className="absolute -top-1.5 -right-1.5 m-0 grid size-5 cursor-pointer place-items-center rounded-full border-0 bg-white p-0 text-ink-2 shadow-[0_0_0_1px_var(--color-line),0_1px_2px_rgb(28_25_23/0.08)] outline-none hover:text-ink focus-visible:shadow-focus"
        >
          <Icon icon={Cancel01Icon} size={12} strokeWidth={2} />
        </button>
      ) : name.trim() ? (
        <span aria-hidden="true" className="pointer-events-none absolute -right-1 -bottom-1 grid size-5.5 place-items-center rounded-full bg-white text-ink-2 shadow-[0_0_0_1px_var(--color-line),0_1px_2px_rgb(28_25_23/0.08)]">
          <Icon icon={Camera01Icon} size={12} />
        </span>
      ) : null}
      <input ref={input} type="file" accept="image/png,image/jpeg,image/webp,image/gif,image/svg+xml" tabIndex={-1} className="hidden" onChange={(event) => void pick(event)} />
    </div>
  );
}
