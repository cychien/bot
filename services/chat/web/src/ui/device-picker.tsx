import type { ReactNode } from "react";
import { Icon, type IconData } from "./icon";

interface DevicePickerProps {
  readonly id: string;
  readonly type: "date" | "time";
  readonly icon: IconData;
  readonly value: string;
  readonly min?: string | undefined;
  readonly onChange: (value: string) => void;
  /** How the value reads. */
  readonly children: ReactNode;
}

/** A field that the device's own calendar or clock fills in. */
export function DevicePicker({ id, type, icon, value, min, onChange, children }: DevicePickerProps) {
  return (
    <div className="relative flex h-10 w-full items-center gap-2.5 rounded-field bg-white px-3 font-sans text-14 text-ink tabular-nums shadow-field transition-shadow focus-within:shadow-focus hover:bg-canvas pointer-coarse:h-12 pointer-coarse:rounded-xl pointer-coarse:px-3.5">
      <span className="truncate">{children}</span>
      <Icon icon={icon} size={16} className="ml-auto shrink-0 text-ink-3" />
      <input
        id={id}
        type={type}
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
