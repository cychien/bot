// The gateway's service-binding entrypoint: what another of the owner's Workers may ask it, with no public route.
// A Worker reaches it only by naming this class in its own wrangler config (`services: [{ binding, service:
// "skills-gateway", entrypoint: "GatewayRpc" }]`), which only the account's owner can deploy. It holds no logic of
// its own: each method is the function a public route already runs.
import { WorkerEntrypoint } from "cloudflare:workers";
import type { Access, GatewayContract, Minted, Refusal, RpcCaller } from "./contract";
import type { Env } from "./env";
import { issue } from "./github";
import { ledger } from "./ledger";

export class GatewayRpc extends WorkerEntrypoint<Env> implements GatewayContract {
  async installationToken(repo: string, access: Access, caller: RpcCaller): Promise<Minted | Refusal> {
    return issue(this.env, { repo, access }, { machine: caller, session: null, agent: null });
  }

  async machineToken(token: string): Promise<string | null> {
    if (typeof token !== "string" || !token) return null;
    return ledger(this.env).tokenName(token);
  }
}
