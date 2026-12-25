interface Props {
  readonly label: string;
  readonly title?: string;
  readonly disabled?: boolean;
  readonly onClick: () => void;
}

/** A small action in a line of text, about what that line says. */
export function TextAction({ label, title, disabled, onClick }: Props) {
  return (
    <button type="button" title={title} disabled={disabled} className="relative m-0 shrink-0 cursor-pointer self-stretch border-0 bg-transparent p-0 font-sans [font-size:inherit] font-medium text-ink underline underline-offset-3 disabled:cursor-default disabled:no-underline disabled:opacity-45 pointer-coarse:after:absolute pointer-coarse:after:-inset-x-1 pointer-coarse:after:-inset-y-2.5" onClick={onClick}>
      {label}
    </button>
  );
}
