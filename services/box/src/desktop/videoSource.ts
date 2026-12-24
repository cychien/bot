import { readFileSync } from "node:fs";

/** Read from beside this module in a checkout. The release build embeds it here, as machines take no .c file. */
export const videoSource = readFileSync(new URL("./video.c", import.meta.url), "utf8");
