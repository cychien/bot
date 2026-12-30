import { fileURLToPath } from "node:url";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

/** The web that checks in the cloud see: a page saying who asked for it, or the status that its path names. */
const web = (request: Request) => {
  const status = Number(/^\/(\d{3})$/.exec(new URL(request.url).pathname)?.[1] ?? 200);
  return new Response(`${request.url} for ${request.headers.get("user-agent")}`, { status });
};

export default defineConfig({
  // Above test/harness.ts settle()'s 10 s, so a slow Desk fails with settle's own message, not an opaque timeout.
  // scripts/ holds node tools with their own node:test specs, which run outside the Workers runtime.
  test: {
    include: ["test/**/*.test.ts", "web/test/**/*.test.ts"],
    setupFiles: ["./test/patience.ts"],
    testTimeout: 20_000,
    hookTimeout: 20_000,
    // Its parser imports files without their extension, which the Workers runtime does not resolve.
    deps: { optimizer: { ssr: { enabled: true, include: ["fast-formula-parser"] } } },
  },
  plugins: [
    cloudflareTest({
      remoteBindings: false,
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        outboundService: web,
        ai: { binding: "OFFLINE_AI" },
        // Every var the specs rely on, so a local .dev.vars (wrangler dev) cannot change what they see.
        bindings: {
          TIMEZONE: "Asia/Taipei",
          SPRITES_ORG: "bot-979",
          APP_ORIGIN: "https://app.example.com",
          GATEWAY_ORIGIN: "https://gw.example.com",
          MAIL_ADDRESS: "*@in.example.com",
          RP_ID: "example.com",
          SIGNIN_RETURN_ORIGINS: "http://127.0.0.1:*, https://review.example.com",
          // A key pair made for the specs alone.
          VAPID_PUBLIC_KEY: "BErPnDphQZLtJKz5Jynd0OaUzWCBFJodbU77GQxj7ZT-t87eVikl-_94hpz0d1bWEaq3bI4tz14_iijizMv2hQw",
          VAPID_PRIVATE_KEY: "4_5F7xJi2_iqjgEhB-3xMrE9Q341_U3F17fnNEiMsKE",
          APNS_KEY: `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgbyQIWChX45CvCs0q
PeFNbiUh34+YUtf8imp4Nu+Ns9ShRANCAAR0QYJFvvQLT07hgNdoNayiCByUyHYh
cw47Mn0jLqqyVeGV9y8fRGuRkfLeNgA8daUDiKEBY2LLeAovXD5W33OX
-----END PRIVATE KEY-----`,
          APNS_KEY_ID: "ABC123DEFG",
          APNS_TEAM_ID: "TEAM123456",
        },
        workers: [
          { name: "gateway", modules: true, scriptPath: here("./test/fakes/gateway.js"), compatibilityDate: "2026-11-01" },
          { name: "telemetry", modules: true, scriptPath: here("./test/fakes/telemetry.js"), compatibilityDate: "2026-11-01" },
        ],
      },
    }),
  ],
});
