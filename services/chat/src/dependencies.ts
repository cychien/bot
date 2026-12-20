import type { Item } from "./config.ts";
import { SKILL_NAME } from "./skill.ts";

export type Dependency = { kind: "automation" | "skill" | "memory" | "connector"; key: string };
type Node = Pick<Item, "kind" | "key"> | Dependency;
const id = (ref: Node) => `${ref.kind}:${ref.key}`;

export function tracksDependencies(kind: string): kind is Exclude<Dependency["kind"], "connector"> {
  return kind === "automation" || kind === "skill" || kind === "memory";
}

export function parseDependencies(value: unknown): Dependency[] | string {
  if (!Array.isArray(value)) return "dependsOn must be a list of {kind, key} references.";
  const unique = new Map<string, Dependency>();
  for (const ref of value) {
    if (!ref || typeof ref !== "object" || Object.keys(ref).some(k => k !== "kind" && k !== "key")
      || (!tracksDependencies(ref.kind) && ref.kind !== "connector") || typeof ref.key !== "string" || !SKILL_NAME.test(ref.key)) {
      return "Each dependency needs only a kind (automation, skill, memory or connector) and a key from this bot.";
    }
    unique.set(id(ref), { kind: ref.kind, key: ref.key });
  }
  return [...unique.values()].sort((a, b) => id(a).localeCompare(id(b)));
}

export class Dependencies {
  private readonly outgoing = new Map<string, Dependency[]>();
  private readonly incoming = new Map<string, Dependency[]>();

  constructor(items: Item[]) {
    const skills = new Set(items.filter(i => i.kind === "skill").map(i => i.key));
    for (const item of items) {
      if (!tracksDependencies(item.kind)) continue;
      const refs = new Map((item.dependsOn ?? []).map(ref => [id(ref), ref]));
      if (item.kind === "automation") {
        const trigger = item.body.trigger;
        if (trigger.on === "event") refs.set("connector:" + trigger.connection, { kind: "connector", key: trigger.connection });
        for (const [, key] of item.body.prompt.matchAll(/\$([a-z0-9][a-z0-9-]{0,39})(?![\w-])/g)) {
          if (skills.has(key)) refs.set("skill:" + key, { kind: "skill", key });
        }
      }
      this.outgoing.set(id(item), [...refs.values()]);
      for (const target of refs.keys()) {
        const users = this.incoming.get(target) ?? [];
        users.push({ kind: item.kind, key: item.key });
        this.incoming.set(target, users);
      }
    }
  }

  describe(node: Node) {
    const dependsOn = this.outgoing.get(id(node));
    const dependents = this.incoming.get(id(node));
    const usedBy = node.kind === "skill" ? dependents?.filter(d => d.kind === "automation").map(d => d.key) : undefined;
    return {
      ...(dependsOn?.length && { dependsOn }),
      ...(dependents && { dependents }),
      ...(usedBy?.length && { usedBy }),
    };
  }

  removalProblem(node: Node): string | undefined {
    const users = this.incoming.get(id(node));
    if (users) return `${id(node)} is still used by ${users.map(id).join(", ")}. Keep it or update those tasks first.`;
  }

  updateProblem(node: Item, connectors: Set<string>): string | undefined {
    for (const ref of node.dependsOn ?? []) {
      const exists = ref.kind === "connector" ? connectors.has(ref.key) : this.outgoing.has(id(ref));
      if (!exists) return `Missing dependency ${id(ref)}. Check list_settings for this bot first.`;
    }
    const pending = [...(this.outgoing.get(id(node)) ?? [])];
    const seen = new Set<string>();
    while (pending.length) {
      const key = id(pending.pop()!);
      if (key === id(node)) return "Dependencies cannot form a cycle.";
      if (seen.has(key)) continue;
      seen.add(key);
      for (const next of this.outgoing.get(key) ?? []) pending.push(next);
    }
  }
}
