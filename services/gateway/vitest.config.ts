import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// The telemetry the gateway binds, as far as the gateway can tell: it keeps what it is sent, so a test reads the call
// records and forwarded logs back with `seen()`.
const TELEMETRY = `
import { WorkerEntrypoint } from "cloudflare:workers";
let calls = [];
let forwarded = [];
let sent = {};
export class TelemetryRpc extends WorkerEntrypoint {
  async recordCall(call) {
    calls.push(call);
  }
  async ingestLogs(request, machine) {
    const contentType = request.headers.get("content-type");
    forwarded.push({ machine, contentType, authorization: request.headers.get("authorization"), body: new TextDecoder().decode(await request.arrayBuffer()) });
    if (!contentType.includes("application/json")) return Response.json({ error: "unsupported_media_type" }, { status: 415 });
    return Response.json({ partialSuccess: {} });
  }
  async messages({ account }, { since, until }) {
    if (sent[account] === "down") throw new Error("telemetry is down");
    return (sent[account] ?? []).filter(({ at }) => at >= since && at < until);
  }
  async setMessages(account, counts) {
    sent[account] = counts;
  }
  async seen() {
    return { calls, forwarded };
  }
  async reset() {
    calls = [];
    forwarded = [];
    sent = {};
  }
}
export default { fetch: () => new Response(null, { status: 404 }) };
`;

export default defineConfig({
  // Above the 10 s of test/patience.ts, so a wait that fails says what it waited for.
  test: { setupFiles: ["./test/patience.ts"], testTimeout: 20_000 },
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        // Every var the specs rely on, so a local .dev.vars (wrangler dev) cannot change what they see.
        bindings: {
          TEST_MIGRATIONS: await readD1Migrations(new URL("./migrations", import.meta.url).pathname),
          TOKEN_KEYS: "test:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
          KEK: "S0VLS0VLS0VLS0VLS0VLS0VLS0VLS0VLS0VLS0VLS0U",
          EGRESS_RELAY_URL: "",
          EGRESS_RELAY_SECRET: "",
          CUSTOM_CONNECTOR_EGRESS: "public",
          MACHINE_SESSIONS: "",
          GATEWAY_ORIGIN: "https://gw.example.com",
          APP_ORIGIN: "https://app.example.com",
          EMAIL_FROM: "no-reply@example.com",
          // Unset, as on the workers.dev staging host: the pages' RP ID is their host, apart from the client's.
          RP_ID: "",
          // Unset, so a spending grant waits for the owner unless a spec sets a budget.
          RUN_DAILY_BUDGET_USD: "",
          GOOGLE_CLIENT_ID: "client-1",
          GOOGLE_CLIENT_SECRET: "client-secret",
          GITHUB_APP_ID: "424242",
          OWNER_GIT_NAME: "owner",
          OWNER_GIT_EMAIL: "owner@example.com",
          LAND_RELAY_URL: "https://land-relay.example.workers.dev",
          CLOUDFLARE_DEPLOY_TOKEN: "cf-deploy-token",
          CLOUDFLARE_ACCOUNT_ID: "cf-account",
          ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com",
          ACCESS_AUD: "aud-tag",
          ADMIN_EMAILS: "owner@example.com",
          STATE_KEY: "state-key-for-specs",
          GOOGLE_SIGNIN_CLIENT_ID: "signin-client",
          GOOGLE_SIGNIN_CLIENT_SECRET: "signin-secret",
          GOOGLE_SIGNIN_API: "",
          TIMEZONE: "Asia/Taipei",
        },
        workers: [
          {
            name: "telemetry",
            modules: [{ type: "ESModule", path: "index.js", contents: TELEMETRY }],
            compatibilityDate: "2026-11-01",
          },
        ],
      },
    }),
  ],
});
