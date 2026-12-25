import { CheckIcon, Copy01Icon } from "@hugeicons/core-free-icons";
import { useEffect, useRef, useState } from "react";
import { IconButton } from "./button";

export function useCopy(): { readonly copied: boolean; readonly copy: (value: string) => void } {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return {
    copied,
    copy(value) {
      void navigator.clipboard.writeText(value).then(() => {
        setCopied(true);
        window.clearTimeout(timer.current);
        timer.current = window.setTimeout(() => setCopied(false), 1500);
      });
    },
  };
}

export function CopyButton({ value, label = "Copy", size = "sm" }: { readonly value: string; readonly label?: string; readonly size?: "sm" | "md" }) {
  const { copied, copy } = useCopy();
  return <IconButton size={size} icon={copied ? CheckIcon : Copy01Icon} label={copied ? "Copied" : label} className={copied ? "text-ok-ink hover:text-ok-ink" : undefined} onClick={() => copy(value)} />;
}
