import { cx } from "./cx";

interface SegmentsProps<T> {
  readonly label: string;
  readonly value: T;
  readonly options: readonly (readonly [value: T, label: string])[];
  readonly onPick: (value: T) => void;
}

export function Segments<T extends string | boolean>({ label, value, options, onPick }: SegmentsProps<T>) {
  return (
    <div role="group" aria-label={label} className="inline-flex gap-0.5 rounded-[10px] bg-subtle p-0.75 pointer-coarse:rounded-full">
      {options.map(([option, name]) => (
        <button
          key={String(option)}
          type="button"
          aria-pressed={option === value}
          onClick={() => onPick(option)}
          className={cx(
            "m-0 h-7 cursor-pointer rounded-[7px] border-0 px-3 py-0 font-sans text-13 font-medium whitespace-nowrap outline-none focus-visible:shadow-focus pointer-coarse:h-9 pointer-coarse:rounded-full pointer-coarse:px-4",
            option === value ? "bg-white text-ink shadow-chosen" : "bg-transparent text-ink-3 hover:text-ink",
          )}
        >
          {name}
        </button>
      ))}
    </div>
  );
}
