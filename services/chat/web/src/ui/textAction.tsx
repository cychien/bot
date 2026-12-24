interface Props {
  readonly label: string;
  readonly disabled?: boolean;
  readonly onClick: () => void;
}

/** A small action in a line of text, about what that line says. */
export function TextAction({ label, disabled, onClick }: Props) {
  return (
    <button type="button" disabled={disabled} className="m-0 shrink-0 cursor-pointer self-stretch border-0 bg-transparent p-0 font-sans [font-size:inherit] font-medium text-ink underline underline-offset-3 disabled:cursor-default disabled:no-underline disabled:opacity-45" onClick={onClick}>
      {label}
    </button>
  );
}
