import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const migrations = await readD1Migrations(new URL("./migrations", import.meta.url).pathname);

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          TEST_MIGRATIONS: migrations,
          DATAFORSEO_LOGIN: "login",
          DATAFORSEO_PASSWORD: "password",
          GOOGLE_CLIENT_ID: "client-1",
          GOOGLE_CLIENT_SECRET: "client-secret",
          GOOGLE_REFRESH_TOKEN: "refresh-1",
          GITHUB_APP_ID: "424242",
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
