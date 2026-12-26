import { Cancel01Icon } from "@hugeicons/core-free-icons";
import type { ReactNode } from "react";
import { IconButton } from "./ui/button";
import { cx } from "./ui/cx";
import { Pill } from "./ui/panel";

const TILES = {
  bot: "bg-bubble text-ink",
  brand: "bg-white shadow-tile",
  open: "bg-file-green-soft text-file-green",
  merged: "bg-ability-soft text-ability-ink",
};

export function CardHead({ mark, tile = "bot", title, detail, trail }: { mark: ReactNode; tile?: keyof typeof TILES; title: ReactNode; detail?: ReactNode; trail?: ReactNode }) {
  return (
    <div className={cx("flex min-w-0 gap-3", detail ? "items-start" : "items-center")}>
      <span className={cx("grid size-10 shrink-0 place-items-center rounded-field", TILES[tile])}>{mark}</span>
      <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
        <h3 className="text-balance">{title}</h3>
        {detail && <p className="m-0 text-13 leading-[1.5] text-pretty text-ink-2">{detail}</p>}
      </div>
      {trail}
    </div>
  );
}

export function CardClose({ label, disabled, onClick }: { label: string; disabled?: boolean; onClick: () => void }) {
  return <IconButton icon={Cancel01Icon} label={label} size="sm" disabled={disabled} className="-my-0.5 -mr-1 pointer-coarse:-my-2 pointer-coarse:-mr-2.5" onClick={onClick} />;
}

export function CardState({ children, good = false }: { children: ReactNode; good?: boolean }) {
  const text = <span className="max-w-40 truncate">{children}</span>;
  return good ? <Pill tone="good">{text}</Pill> : <span className="inline-flex shrink-0 text-13 font-medium text-ink-3">{text}</span>;
}
