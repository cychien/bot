import { CheckIcon } from "@hugeicons/core-free-icons";
import { forwardRef, type InputHTMLAttributes, type ReactNode, type TextareaHTMLAttributes } from "react";
import { cx } from "./cx";
import { Icon } from "./icon";

const CONTROL =
  "flex h-10 min-w-0 items-center rounded-field bg-white px-3 text-14 text-ink shadow-field transition-shadow focus-within:shadow-focus has-[:disabled]:bg-canvas has-[:disabled]:text-ink-3";

export function Field({ label, required = false, hint, error, htmlFor, children, className }: { readonly label: ReactNode; readonly required?: boolean; readonly hint?: ReactNode; readonly error?: ReactNode; readonly htmlFor?: string | undefined; readonly children: ReactNode; readonly className?: string | undefined }) {
  return (
    <div className={cx("grid min-w-0 content-start gap-1.5", className)}>
      <label htmlFor={htmlFor} className="text-13 font-medium text-ink">
        {label}
        {required ? (
          <span aria-hidden="true" className="ml-0.5 text-bad">
            *
          </span>
        ) : null}
      </label>
      {children}
      {error ? (
        <p role="alert" className="m-0 text-12 text-bad">
          {error}
        </p>
      ) : hint ? (
        <p className="m-0 text-12 text-ink-3">{hint}</p>
      ) : null}
    </div>
  );
}

export function Checkbox({ checked, disabled, onChange, className }: Pick<InputHTMLAttributes<HTMLInputElement>, "checked" | "disabled" | "onChange" | "className">) {
  return (
    <span className={cx("relative inline-flex size-4 shrink-0 align-[-0.125em] has-disabled:opacity-45", className)}>
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={onChange}
        className="m-0 size-full appearance-none rounded-[4px] border border-solid border-ink-3 bg-white checked:border-ink checked:bg-ink enabled:cursor-pointer forced-colors:appearance-auto"
      />
      {checked && <Icon icon={CheckIcon} size={16} className="pointer-events-none absolute inset-0 text-white forced-colors:hidden" />}
    </span>
  );
}

export const Input = forwardRef<HTMLInputElement, Omit<InputHTMLAttributes<HTMLInputElement>, "prefix"> & { readonly mono?: boolean; readonly controlClassName?: string | undefined }>(function Input(
  { mono = false, className, controlClassName, ...props },
  ref,
) {
  return (
    <div className={cx(CONTROL, className)}>
      <input
        ref={ref}
        className={cx("m-0 h-full min-w-0 flex-1 border-0 bg-transparent p-0 text-ink outline-none placeholder:text-ink-3", mono ? "font-mono text-13" : "font-sans text-14", "max-sm:text-16", controlClassName)}
        {...props}
      />
    </div>
  );
});

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement> & { readonly mono?: boolean }>(function Textarea({ mono = false, className, ...props }, ref) {
  return (
    <textarea
      ref={ref}
      className={cx(
        "m-0 block min-h-24 w-full resize-y rounded-field border-0 bg-white px-3 py-2.5 leading-[1.55] max-sm:text-16 text-ink shadow-field outline-none transition-shadow placeholder:text-ink-3 focus:shadow-focus",
        mono ? "font-mono text-13" : "font-sans text-14",
        className,
      )}
      {...props}
    />
  );
});
