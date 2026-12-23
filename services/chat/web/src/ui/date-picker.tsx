import { Calendar03Icon } from "@hugeicons/core-free-icons";
import { Icon } from "./icon";

/** A day as `2026-12-24`, picked in the device's own calendar. */
export function DatePicker({ id, value, min, onChange }: { id: string; value: string; min?: string; onChange: (value: string) => void }) {
  return (
    <div className="relative flex h-10 w-full items-center gap-2.5 rounded-field bg-white px-3 font-sans text-14 text-ink tabular-nums shadow-field transition-shadow focus-within:shadow-focus hover:bg-canvas">
      <span className="truncate">{dayName(value)}</span>
      <Icon icon={Calendar03Icon} size={16} className="ml-auto shrink-0 text-ink-3" />
      <input
        id={id}
        type="date"
        required
        value={value}
        min={min}
        onClick={(e) => e.currentTarget.showPicker?.()}
        onChange={(e) => e.target.value && onChange(e.target.value)}
        className="absolute inset-0 m-0 size-full cursor-pointer border-0 p-0 opacity-0"
      />
    </div>
  );
}

function dayName(value: string): string {
  const day = new Date(`${value}T00:00`);
  const thisYear = day.getFullYear() === new Date().getFullYear();
  return day.toLocaleDateString("en-US", { month: "short", day: "numeric", ...(thisYear ? { weekday: "short" } : { year: "numeric" }) });
}
