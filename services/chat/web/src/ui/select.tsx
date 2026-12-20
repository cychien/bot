import { Select as BaseSelect } from "@base-ui/react/select";
import { ArrowDown01Icon, CheckIcon } from "@hugeicons/core-free-icons";
import type { ReactNode } from "react";
import { cx } from "./cx";
import { Icon } from "./icon";

export interface SelectOption<V extends string> {
  readonly value: V;
  readonly label: ReactNode;
  /** Shown quiet after the label, in the list and in the trigger. */
  readonly hint?: ReactNode;
  /** A leading mark, such as a brand logo. */
  readonly mark?: ReactNode;
  readonly disabled?: boolean;
}

/** The one dropdown for picking a value in a form, the height of an input. */
export function Select<V extends string>({ id, value, onChange, options, label, placeholder, placeholderMark, disabled, required }: { readonly id?: string | undefined; readonly value: V | null; readonly onChange: (value: V) => void; readonly options: readonly SelectOption<V>[]; readonly label: string; readonly placeholder?: string; readonly placeholderMark?: ReactNode; readonly disabled?: boolean; readonly required?: boolean }) {
  const selected = options.find((option) => option.value === value);
  return (
    <BaseSelect.Root<V> value={value} onValueChange={(next) => next !== null && onChange(next)} disabled={disabled} required={required}>
      <BaseSelect.Trigger
        id={id}
        aria-label={label}
        className="m-0 flex h-10 w-full min-w-0 cursor-pointer items-center gap-2.5 rounded-field border-0 bg-white px-3 text-left font-sans text-14 text-ink shadow-field outline-none transition-shadow focus-visible:shadow-focus disabled:cursor-default disabled:bg-canvas disabled:text-ink-3 data-[popup-open]:shadow-focus"
      >
        {selected ? selected.mark : placeholderMark}
        <span className={cx("min-w-0 flex-1 truncate", !selected && "text-ink-3")}>{selected ? selected.label : (placeholder ?? label)}</span>
        {selected?.hint ? <span className="shrink-0 text-13 text-ink-3">{selected.hint}</span> : null}
        <Icon icon={ArrowDown01Icon} size={16} className="text-ink-3" />
      </BaseSelect.Trigger>
      <BaseSelect.Portal>
        <BaseSelect.Positioner sideOffset={6} alignItemWithTrigger={false} className="z-[60] outline-none">
          <BaseSelect.Popup className="max-h-[min(var(--available-height),--spacing(80))] min-w-[var(--anchor-width)] origin-[var(--transform-origin)] overflow-y-auto rounded-lg bg-white p-1 font-sans shadow-pop outline-none transition-[opacity,scale] duration-100 data-ending-style:scale-[0.98] data-ending-style:opacity-0 data-starting-style:scale-[0.98] data-starting-style:opacity-0">
            <BaseSelect.List>
              {options.map((option) => (
                <BaseSelect.Item
                  key={option.value}
                  value={option.value}
                  disabled={option.disabled}
                  className="flex h-9 cursor-pointer items-center gap-2.5 rounded-md px-2.5 text-14 text-ink outline-none select-none data-disabled:cursor-default data-disabled:opacity-45 data-highlighted:bg-subtle"
                >
                  {option.mark}
                  <BaseSelect.ItemText className="min-w-0 truncate">{option.label}</BaseSelect.ItemText>
                  {option.hint ? <span className="ml-auto shrink-0 pl-3 text-13 text-ink-3">{option.hint}</span> : null}
                  <BaseSelect.ItemIndicator className={cx("flex text-ink", !option.hint && "ml-auto")}>
                    <Icon icon={CheckIcon} size={14} />
                  </BaseSelect.ItemIndicator>
                </BaseSelect.Item>
              ))}
            </BaseSelect.List>
          </BaseSelect.Popup>
        </BaseSelect.Positioner>
      </BaseSelect.Portal>
    </BaseSelect.Root>
  );
}
