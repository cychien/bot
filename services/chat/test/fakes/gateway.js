// The gateway's GatewayRpc as chat sees it: bot tokens named after Sprites (which a spec may revoke), and a fixed
// day of spending.
import { WorkerEntrypoint } from "cloudflare:workers";

const TOKENS = { "bot-brew": "brew-site", "bot-seo": "seo", "bot-laptop": "laptop" };
const revoked = new Set();

export class GatewayRpc extends WorkerEntrypoint {
  async machineToken(token) {
    return revoked.has(token) ? null : (TOKENS[token] ?? null);
  }

  /** Spec controls, not part of the gateway's contract. */
  async revoke(token) {
    revoked.add(token);
  }

  async restore() {
    revoked.clear();
  }

  async spending() {
    return {
      spentUsd: 0.52,
      byVia: { grant: 0.4, ticket: 0.12 },
      grants: [
        { id: "g_1", status: "active", capUsd: 5, spentUsd: 0.4 },
        { id: "g_0", status: "ended", capUsd: 1, spentUsd: 1 },
      ],
    };
  }
}

export default { fetch: () => new Response(null, { status: 404 }) };
