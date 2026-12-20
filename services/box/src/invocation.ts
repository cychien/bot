export function frontMatter(source: string): string {
  return /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(source)?.[1] ?? "";
}

export function manualOnly(source: string): boolean {
  return /^disable-model-invocation:[ \t]*true[ \t]*$/m.test(frontMatter(source));
}

export function ownerOnly(files: readonly { path: string; text: string }[]): boolean {
  return files.some(file => (file.path === "SKILL.md" && manualOnly(file.text)) ||
    (file.path === "agents/openai.yaml" && /^\s*allow_implicit_invocation:\s*false\s*$/m.test(file.text)));
}
