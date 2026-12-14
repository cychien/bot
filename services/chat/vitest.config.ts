import { fileURLToPath } from "node:url";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

function worker() {
  return cloudflareTest({
    wrangler: { configPath: "./wrangler.jsonc" },
    miniflare: {
      // Every var the specs rely on, so a local .dev.vars (wrangler dev) cannot change what they see.
      bindings: {
        TIMEZONE: "Asia/Taipei",
        TELEGRAM_API: "https://api.telegram.org",
        TELEGRAM_API_TOKEN: "tg-token",
        TELEGRAM_WEBHOOK_SECRET: "hook-secret",
        OWNER_TELEGRAM_ID: "1001",
        SPRITES_TOKEN: "sprites-token",
        SPRITES_ORG: "bot-979",
        APP_ORIGIN: "https://app.example.com",
        RP_ID: "example.com",
      },
      workers: [
        { name: "gateway", modules: true, scriptPath: here("./test/fakes/gateway.js"), compatibilityDate: "2026-11-01" },
        { name: "telemetry", modules: true, scriptPath: here("./test/fakes/telemetry.js"), compatibilityDate: "2026-11-01" },
      ],
    },
  });
}

// services/phase.json ships phase 1, which the phase1 project proves inert; the phase2 project builds the same Worker
// with the switch flipped, as a deploy after the flip would.
export default defineConfig({
  test: {
    projects: [
      { plugins: [worker()], test: { name: "phase1", include: ["test/phase1.test.ts"] } },
      {
        plugins: [worker()],
        resolve: { alias: [{ find: /^\.\.\/\.\.\/phase\.json$/, replacement: here("./staging/phase.json") }] },
        test: { name: "phase2", include: ["test/**/*.test.ts"], exclude: ["test/phase1.test.ts"] },
      },
    ],
  },
});
