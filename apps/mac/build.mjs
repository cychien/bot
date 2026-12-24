// Builds what the app runs into dist/: its code, and the small programs for what only macOS knows.
import { execFile } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { promisify } from "node:util";
import { build } from "esbuild";

const run = promisify(execFile);
const ARCHES = ["arm64", "x86_64"];
/** The oldest macOS that Electron runs on. */
const MACOS = "13.0";

rmSync("dist/app", { recursive: true, force: true });
mkdirSync("dist/app", { recursive: true });
for (const [from, to] of [["src/lost.html", "lost.html"], ["assets/bucky.png", "bucky.png"], ["assets/menubarTemplate.png", "menubarTemplate.png"], ["assets/menubarTemplate@2x.png", "menubarTemplate@2x.png"]]) copyFileSync(from, `dist/app/${to}`);

async function helper(name) {
  const [from, to] = [`native/${name}.swift`, `dist/${name}`];
  if (existsSync(to) && statSync(to).mtimeMs > statSync(from).mtimeMs) return;
  await Promise.all(ARCHES.map((arch) => run("swiftc", ["-O", "-target", `${arch}-apple-macos${MACOS}`, from, "-o", `${to}-${arch}`])));
  await run("lipo", ["-create", ...ARCHES.map((arch) => `${to}-${arch}`), "-output", to]);
}

await Promise.all([
  build({ entryPoints: ["src/main.ts", "src/preload.ts"], outdir: "dist/app", outExtension: { ".js": ".cjs" }, bundle: true, platform: "node", format: "cjs", target: "node24", external: ["electron"], logLevel: "warning" }),
  helper("connection"),
  helper("front"),
]);
