import { Calendar03Icon } from "@hugeicons/core-free-icons";
import { DevicePicker } from "./device-picker";

/** A day as `2026-12-24`, picked in the device's own calendar. */
export function DatePicker({ id, value, min, onChange }: { id: string; value: string; min?: string; onChange: (value: string) => void }) {
  return <DevicePicker id={id} type="date" icon={Calendar03Icon} value={value} min={min} onChange={onChange}>{dayName(value)}</DevicePicker>;
}

function dayName(value: string): string {
  const day = new Date(`${value}T00:00`);
  const thisYear = day.getFullYear() === new Date().getFullYear();
  return day.toLocaleDateString("en-US", { month: "short", day: "numeric", ...(thisYear ? { weekday: "short" } : { year: "numeric" }) });
}
