import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// The gateway the relay binds, as far as the relay can tell: the two methods of GatewayContract. Tests never reach
// the real gateway or GitHub; a test that needs a refusal names the repository "refused/<error>".
const GATEWAY = `
import { WorkerEntrypoint } from "cloudflare:workers";
export class GatewayRpc extends WorkerEntrypoint {
  async installationToken(repo, access, caller) {
    if (repo.startsWith("refused/")) return { status: 409, error: repo.slice(8), message: "refused by the test gateway" };
    return { token: "ghs_test", expires_at: "2099-01-01T00:00:00Z", bot: "cychien-land[bot]", repo, access, permissions: {} };
  }
  async machineToken(token) {
    return token === "machine-token" ? "test-machine" : null;
  }
}
export default { fetch: () => new Response(null, { status: 404 }) };
`;

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: { GITHUB_WEBHOOK_SECRET: "webhook-secret" },
        workers: [
          {
            name: "skills-gateway",
            modules: [{ type: "ESModule", path: "index.js", contents: GATEWAY }],
            compatibilityDate: "2026-11-01",
          },
        ],
      },
    }),
  ],
});
