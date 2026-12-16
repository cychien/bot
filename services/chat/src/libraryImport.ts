import type { SkillFile } from "./config.ts";
import snapshot from "./library-import.json" with { type: "json" };

/** The library repository's account-level instructions and skills at commit `from`, given once to the founder's shared
 * settings when skit stopped placing them on bots. Like a migration's data, it does not follow later library edits. */
export const LIBRARY_IMPORT: { from: string; instructions: string; skills: { key: string; files: SkillFile[] }[] } = snapshot;
