// A pull request's `## Preview` mark, read as land_lib's `policy.preview_mark` reads it. Both parsers are held to
// `test/fixtures/preview_marks.json`.

const HEADING = /^##\s+Preview\s*$/i;
const MARK = "<!-- land:preview v1 ";
const MARK_END = " -->";

/** Whether the body's `## Preview` mark names a deployed preview that was not removed: the first non-empty line of the
 * section is the mark, its JSON names a 40-hex head and a url, and it is not marked removed. */
export function previewLive(body: string | null | undefined): boolean {
  const lines = (body ?? "").split("\n");
  const at = lines.findIndex((line) => HEADING.test(line.trim()));
  if (at < 0) return false;
  const section: string[] = [];
  for (const line of lines.slice(at + 1)) {
    if (line.startsWith("## ")) break;
    section.push(line);
  }
  const first = section.map((line) => line.trim()).find((line) => line !== "") ?? "";
  if (!(first.startsWith(MARK) && first.endsWith(MARK_END))) return false;
  let data: unknown;
  try {
    data = JSON.parse(first.slice(MARK.length, first.length - MARK_END.length));
  } catch {
    return false;
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) return false;
  const mark = data as Record<string, unknown>;
  return typeof mark.head === "string" && /^[0-9a-f]{40}$/.test(mark.head)
    && typeof mark.url === "string" && mark.url.trim() !== "" && mark.removed !== true;
}
