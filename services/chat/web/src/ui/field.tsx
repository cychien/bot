import { CheckIcon, Search01Icon } from "@hugeicons/core-free-icons";
import { forwardRef, type InputHTMLAttributes, type ReactNode, type TextareaHTMLAttributes, useImperativeHandle, useLayoutEffect, useRef } from "react";
import { cx } from "./cx";
import { Icon } from "./icon";
import { isTouch } from "./media";

const CONTROL =
  "flex h-10 min-w-0 items-center rounded-field bg-white px-3 text-14 pointer-coarse:px-3.5 text-ink shadow-field transition-shadow focus-within:shadow-focus has-[:disabled]:bg-canvas has-[:disabled]:text-ink-3";
const TOUCH_BOX = "pointer-coarse:h-12 pointer-coarse:rounded-xl";
const TOUCH_PILL = "pointer-coarse:h-11 pointer-coarse:rounded-full pointer-coarse:bg-subtle pointer-coarse:shadow-none pointer-coarse:focus-within:shadow-none";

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
    <span className={cx("relative inline-flex size-4 shrink-0 align-[-0.125em] pointer-coarse:size-5.5 has-disabled:opacity-45", className)}>
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={onChange}
        className="m-0 size-full appearance-none rounded-[4px] pointer-coarse:rounded-full border border-solid border-ink-3 bg-white checked:border-ink checked:bg-ink enabled:cursor-pointer forced-colors:appearance-auto"
      />
      {checked && <Icon icon={CheckIcon} size={16} className="pointer-events-none absolute inset-0 m-auto text-white forced-colors:hidden" />}
    </span>
  );
}

interface InputProps extends InputHTMLAttributes<HTMLInputElement> {
  readonly mono?: boolean;
  readonly controlClassName?: string | undefined;
  /** What stands before the text, and after it. */
  readonly lead?: ReactNode;
  readonly trail?: ReactNode;
  /** The shape a search field has under a finger. */
  readonly pill?: boolean;
}

export const Input = forwardRef<HTMLInputElement, InputProps>(function Input({ mono = false, className, controlClassName, lead, trail, pill = false, autoFocus = false, ...props }, ref) {
  const input = useRef<HTMLInputElement>(null);
  useImperativeHandle(ref, () => input.current!);

  // React's own autoFocus has Safari throw the whole page about.
  useLayoutEffect(() => {
    if (autoFocus) input.current!.focus({ preventScroll: true });
  }, []);

  return (
    <div className={cx(CONTROL, pill ? TOUCH_PILL : TOUCH_BOX, className)}>
      {lead}
      <input
        ref={input}
        className={cx("m-0 h-full min-w-0 flex-1 border-0 bg-transparent p-0 text-ink outline-none placeholder:text-ink-3", mono ? "font-mono text-13 pointer-coarse:text-14" : "font-sans text-14", controlClassName)}
        {...props}
      />
      {trail}
    </div>
  );
});

export const SearchInput = forwardRef<HTMLInputElement, InputProps>(function SearchInput({ onKeyDown, ...props }, ref) {
  return (
    <Input
      ref={ref}
      type="search"
      enterKeyHint="search"
      pill
      className="gap-2.5"
      controlClassName="appearance-none [&::-webkit-search-cancel-button]:hidden"
      lead={<Icon icon={Search01Icon} size={17} className="text-ink-3" />}
      onKeyDown={(event) => {
        onKeyDown?.(event);
        // What was found is on the page already, so the keyboard's own search key puts it away.
        if (event.key === "Enter" && !event.nativeEvent.isComposing && isTouch()) event.currentTarget.blur();
      }}
      {...props}
    />
  );
});

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement> & { readonly mono?: boolean }>(function Textarea({ mono = false, className, ...props }, ref) {
  return (
    <textarea
      ref={ref}
      className={cx(
        "m-0 block min-h-24 w-full resize-y rounded-field border-0 bg-white px-3 py-2.5 pointer-coarse:resize-none pointer-coarse:rounded-xl pointer-coarse:px-3.5 pointer-coarse:py-3 leading-[1.55] text-ink shadow-field outline-none transition-shadow placeholder:text-ink-3 focus:shadow-focus",
        mono ? "font-mono text-13 pointer-coarse:text-14" : "font-sans text-14",
        className,
      )}
      {...props}
    />
  );
});
