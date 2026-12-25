import { Popover } from "@base-ui/react/popover";
import { Clock01Icon } from "@hugeicons/core-free-icons";
import { useId, useLayoutEffect, useRef } from "react";
import { Button } from "./button";
import { DevicePicker } from "./device-picker";
import { Icon } from "./icon";
import { isTouch } from "./media";

const HOURS = Array.from({ length: 24 }, (_, n) => String(n).padStart(2, "0"));
const MINUTES = Array.from({ length: 60 }, (_, n) => String(n).padStart(2, "0"));

interface TimePickerProps {
  readonly id: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
}

/** A time as `08:30`, picked from two columns, and under a finger on the device's own clock. */
export function TimePicker(props: TimePickerProps) {
  return isTouch() ? <DevicePicker {...props} type="time" icon={Clock01Icon}>{props.value}</DevicePicker> : <TimeColumns {...props} />;
}

function TimeColumns({ id, value, onChange }: TimePickerProps) {
  const [hour, minute] = value.split(":");
  return (
    <Popover.Root>
      <Popover.Trigger
        id={id}
        role="combobox"
        aria-required="true"
        aria-haspopup="dialog"
        className="m-0 flex h-10 w-full cursor-pointer items-center gap-2.5 rounded-field border-0 bg-white px-3 font-sans text-14 text-ink tabular-nums shadow-field outline-none transition-shadow hover:bg-canvas focus-visible:shadow-focus data-[popup-open]:shadow-focus"
      >
        {value}
        <Icon icon={Clock01Icon} size={16} className="ml-auto text-ink-3" />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner align="end" sideOffset={6} className="z-[60] max-w-(--available-width)">
          <Popover.Popup
            aria-label="Pick a time"
            initialFocus={(type) => type === "keyboard" ? true : null}
            className="grid w-[max(12rem,var(--anchor-width))] max-w-full origin-(--transform-origin) grid-cols-2 gap-2 rounded-lg bg-white p-2 font-sans text-14 text-ink shadow-pop outline-none transition-[opacity,scale] duration-100 data-starting-style:scale-[0.98] data-starting-style:opacity-0 data-ending-style:opacity-0"
          >
            <TimeColumn label="Hour" options={HOURS} value={hour} onChange={(next) => onChange(`${next}:${minute}`)} />
            <TimeColumn label="Minute" options={MINUTES} value={minute} onChange={(next) => onChange(`${hour}:${next}`)} />
            <Popover.Close render={<Button variant="primary" size="sm" className="col-span-2" />}>Done</Popover.Close>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

function TimeColumn({ label, options, value, onChange }: { label: string; options: string[]; value: string; onChange: (value: string) => void }) {
  const id = useId();
  const selected = useRef<HTMLLabelElement>(null);
  useLayoutEffect(() => {
    selected.current?.scrollIntoView({ block: "center" });
  }, []);

  return (
    <div className="text-center">
      <div id={id} className="mb-1 text-12 font-medium text-ink-3">{label}</div>
      <div role="radiogroup" aria-labelledby={id} className="h-45 max-h-[calc(var(--available-height)-5rem)] overflow-y-auto overscroll-contain tabular-nums [scrollbar-width:thin]">
        {options.map((option) => (
          <label
            key={option}
            ref={option === value ? selected : undefined}
            className="relative grid h-9 cursor-pointer place-items-center rounded-md hover:bg-subtle has-checked:bg-ink has-checked:text-white has-focus-visible:outline-2 has-focus-visible:-outline-offset-4 has-focus-visible:outline-white/60"
          >
            <input className="sr-only" type="radio" name={id} value={option} checked={value === option} onChange={() => onChange(option)} />
            {option}
          </label>
        ))}
      </div>
    </div>
  );
}
