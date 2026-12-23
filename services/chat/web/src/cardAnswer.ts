/** The options an owner's message picked, as a question card sends them, or null when they answered in their own words. */
export function pickedOptions(options: readonly string[], said: string, multi: boolean): string[] | null {
  if (options.includes(said)) return [said];
  if (!multi) return null;
  const picked = options.filter((option) => `, ${said}, `.includes(`, ${option}, `));
  const length = picked.reduce((sum, option) => sum + option.length + 2, -2);
  return picked.length && length === said.length ? picked : null;
}
