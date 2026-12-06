import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { build } from "esbuild";
import { defineConfig } from "vitest/config";

const fakeGateway = await build({
  entryPoints: [new URL("./test/fake-gateway.ts", import.meta.url).pathname],
  bundle: true,
  format: "esm",
  platform: "neutral",
  external: ["cloudflare:*"],
  write: false,
});

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      // A re-export from a package, which the export analysis cannot classify; Code Mode makes it a facet.
      additionalExports: { CodemodeRuntime: "DurableObject" },
      miniflare: {
        workers: [
          {
            name: "skills-gateway",
            modules: true,
            script: fakeGateway.outputFiles[0].text,
            compatibilityDate: "2026-11-01",
            durableObjects: { FAKE: "FakeLedger" },
          },
        ],
      },
    }),
  ],
});
