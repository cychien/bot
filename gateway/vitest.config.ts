import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          DATAFORSEO_LOGIN: "login",
          DATAFORSEO_PASSWORD: "password",
          NTFY_TOPIC: "topic",
          ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com",
          ACCESS_AUD: "aud-tag",
          ADMIN_EMAILS: "owner@example.com",
          TIMEZONE: "Asia/Taipei",
        },
      },
    }),
  ],
});
