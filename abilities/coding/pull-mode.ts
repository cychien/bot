export type PullMode = "auto" | "review" | "visual";

export const marker = (mode: PullMode) => `<!-- bucky:coding ${mode} -->`;

export function pullMode(body?: string | null): PullMode | null {
  for (const mode of ["visual", "review", "auto"] as const) {
    if (body?.includes(marker(mode))) return mode;
  }
  return null;
}
