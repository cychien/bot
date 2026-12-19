/** The hat-yellow ring that turns while something works. */
export function Spinner({ size = 12 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 14 14" aria-label="Working" role="img" className="shrink-0 animate-[spin_1.1s_linear_infinite] motion-reduce:animate-none">
      <circle cx="7" cy="7" r="5" fill="none" stroke="var(--color-hat)" strokeWidth="2.2" strokeDasharray="20 12" strokeLinecap="round" />
    </svg>
  );
}
