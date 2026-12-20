import type { MenuEntry } from "../../gateway/src/contract";
import { inputSchema, methodName, providerGlobal } from "../../gateway/src/operationSchema";
import type { BuckyAnswer } from "./wire";

const path = (entry: MenuEntry) => entry.provider + "." + methodName(entry.name);

export function operationHit(entry: MenuEntry, detail: boolean) {
  return {
    kind: "operation" as const, key: entry.name, path: path(entry), title: entry.summary,
    pricing: entry.pricing, ...(detail && { inputSchema: inputSchema(entry) }),
  };
}

export class OperationCatalog {
  readonly entries = new Map<string, MenuEntry>();
  private readonly paths = new Map<string, MenuEntry>();

  constructor(menu: readonly MenuEntry[]) {
    for (const entry of menu) {
      if (!providerGlobal(entry.provider)) continue;
      this.entries.set(entry.name, entry);
      this.paths.set(path(entry), entry);
    }
  }

  exact(query: string) {
    return this.entries.get(query) ?? this.paths.get(query);
  }

  *documents() {
    for (const entry of this.entries.values()) {
      yield { kind: "operation" as const, key: entry.name, title: entry.summary, content: path(entry) };
    }
  }

  list(key: unknown, after: unknown): BuckyAnswer {
    if (key !== undefined) {
      const entry = typeof key === "string" && this.exact(key);
      if (!entry || after !== undefined) return { ok: false, text: "Use a current Gateway operation name or provider.method alone." };
      return { ok: true, text: JSON.stringify([operationHit(entry, true)]) };
    }
    if (after !== undefined && typeof after !== "string") return { ok: false, text: "Use the previous page's next key as after." };
    const keys = [...this.entries.keys()].filter(k => !after || k > after).sort();
    const items = keys.slice(0, 25).map(k => operationHit(this.entries.get(k)!, false));
    return { ok: true, text: JSON.stringify({ items, next: keys.length > items.length ? items.at(-1)!.key : null }) };
  }
}
