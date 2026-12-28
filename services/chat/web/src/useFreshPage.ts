import { useEffect } from "react";
import { anyWritten } from "./drafts";
import { Freshness } from "./freshness";
import { anySaving } from "./saving";

const FIELDS = "textarea, input:not([type=file], [type=checkbox], [type=radio])";

function halfDone(): boolean {
  const typed = [...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(FIELDS)].some(({ value }) => value !== "");
  return typed || anyWritten() || anySaving() || document.querySelector('[role="dialog"], [contenteditable="true"], .terminal-screen') !== null;
}

export function useFreshPage(): void {
  useEffect(() => {
    const freshness = new Freshness({
      running: document.documentElement.outerHTML,
      newest: () => fetch("/", { cache: "no-store" }).then((page) => (page.ok ? page.text() : ""), () => ""),
      halfDone,
      reload: () => location.reload(),
    });
    const turned = () => freshness.seen(!document.hidden);
    turned();
    document.addEventListener("visibilitychange", turned);
    return () => {
      document.removeEventListener("visibilitychange", turned);
      freshness.stop();
    };
  }, []);
}
