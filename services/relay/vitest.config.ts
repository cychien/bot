import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// The gateway the relay binds, as far as the relay can tell: the methods of GatewayContract it calls, and `heard()`,
// which reads back the webhooks handed to githubEvent. Tests never reach
// the real gateway or GitHub; a test that needs a refusal names the repository "refused/<error>".
const GATEWAY = `
import { WorkerEntrypoint } from "cloudflare:workers";
const events = [];
export class GatewayRpc extends WorkerEntrypoint {
  async installationToken(repo, access, caller) {
    if (repo.startsWith("refused/")) return { status: 409, error: repo.slice(8), message: "refused by the test gateway" };
    return { token: "ghs_test", expires_at: "2099-01-01T00:00:00Z", bot: "cychien-land[bot]", repo, access, permissions: {} };
  }
  async identify(token) {
    const name = await this.machineToken(token);
    return name && { account: "owner", bot: name, legacyMachine: name };
  }
  async machineToken(token) {
    return token === "machine-token" ? "test-machine" : null;
  }
  async githubEvent(event, delivery, body) {
    events.push({ event, delivery, action: JSON.parse(body).action });
    return { bots: 1 };
  }
  async heard() {
    return events.splice(0);
  }
}
export default { fetch: () => new Response(null, { status: 404 }) };
`;

// chat's ChatRpc as the relay sees it: it records every landWork and landReview call, and `told()` reads them back.
const CHAT = `
import { WorkerEntrypoint } from "cloudflare:workers";
const calls = [];
export class ChatRpc extends WorkerEntrypoint {
  async landWork(repos) {
    calls.push(repos);
  }
  async landReview(reviews) {
    calls.push(reviews);
  }
  async told() {
    return calls.splice(0);
  }
}
export default { fetch: () => new Response(null, { status: 404 }) };
`;

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: { GITHUB_WEBHOOK_SECRET: "webhook-secret", LAND_GITHUB_WEBHOOK_SECRET: "land-secret" },
        workers: [
          {
            name: "gateway",
            modules: [{ type: "ESModule", path: "index.js", contents: GATEWAY }],
            compatibilityDate: "2026-11-01",
          },
          {
            name: "chat",
            modules: [{ type: "ESModule", path: "index.js", contents: CHAT }],
            compatibilityDate: "2026-11-01",
          },
        ],
      },
    }),
  ],
});
