import { useSyncExternalStore } from "react";

/** The terminals this browser tab holds: one it opened, or took over with Use here. Another device that merely shows
 * the tab must not dial, since a second socket replaces the first. Kept per browser tab, so a reload rejoins. */
const KEY = "terminals";
const KEPT = 8;
const listeners = new Set<() => void>();

function held(): string[] {
  try {
    const value: unknown = JSON.parse(sessionStorage.getItem(KEY) ?? "[]");
    return Array.isArray(value) ? value.filter((t): t is string => typeof t === "string") : [];
  } catch {
    return [];
  }
}

function put(tickets: string[]): void {
  sessionStorage.setItem(KEY, JSON.stringify(tickets.slice(-KEPT)));
  for (const listener of listeners) listener();
}

export function holdTerminal(ticket: string): void {
  if (!held().includes(ticket)) put([...held(), ticket]);
}

export function releaseTerminal(ticket: string): void {
  if (held().includes(ticket)) put(held().filter((t) => t !== ticket));
}

export function useHoldsTerminal(ticket: string): boolean {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => held().includes(ticket),
  );
}
