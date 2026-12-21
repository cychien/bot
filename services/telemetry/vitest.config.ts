import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const migrations = await readD1Migrations(new URL("./migrations", import.meta.url).pathname);

// The gateway telemetry binds, as far as telemetry can tell: one bot token, named "laptop".
const GATEWAY = `
import { WorkerEntrypoint } from "cloudflare:workers";
export class GatewayRpc extends WorkerEntrypoint {
  async runtimeIdentity(token, scope) {
    return token === "bks1.logs" && scope === "logs" ? { account: "aaaaaaaaaaaaaaaa", bot: "laptop", credential: "" } : null;
  }
  async identify(token) {
    if (token === "bot-token") return { account: "owner", bot: "laptop", legacyMachine: "laptop" };
    if (token === "second") return { account: "aaaaaaaaaaaaaaaa", bot: "laptop" };
    if (token === "other") return { account: "aaaaaaaaaaaaaaaa", bot: "other" };
    return null;
  }
  async machineToken(token) {
    return token === "bot-token" ? "laptop" : null;
  }
}
export default { fetch: () => new Response(null, { status: 404 }) };
`;

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: { TEST_MIGRATIONS: migrations },
        workers: [
          {
            name: "gateway",
            modules: [{ type: "ESModule", path: "index.js", contents: GATEWAY }],
            compatibilityDate: "2026-11-01",
          },
        ],
      },
    }),
  ],
});
