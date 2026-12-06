// The gateway's service-binding entrypoint: what another of the owner's Workers may ask it, with no public route.
// A Worker reaches it only by naming this class in its own wrangler config (`services: [{ binding, service:
// "skills-gateway", entrypoint: "GatewayRpc" }]`), which only the account's owner can deploy. It holds no logic of
// its own: each method is the function a public route already runs.
import { WorkerEntrypoint } from "cloudflare:workers";
import { origin, runCall } from "./call";
import type {
  Access,
  CallOutcome,
  Decided,
  GatewayContract,
  GrantAnswer,
  GrantAsk,
  MenuEntry,
  Minted,
  OnBehalf,
  Refusal,
  RpcCaller,
  SpendRange,
  Spending,
} from "./contract";
import type { Env } from "./env";
import { issue } from "./github";
import { ledger } from "./ledger";
import { described } from "./operations";
import { spending } from "./spending";

export class GatewayRpc extends WorkerEntrypoint<Env> implements GatewayContract {
  async installationToken(repo: string, access: Access, caller: RpcCaller): Promise<Minted | Refusal> {
    return issue(this.env, this.ctx, { repo, access }, { machine: caller, session: null, agent: null });
  }

  async machineToken(token: string): Promise<string | null> {
    if (typeof token !== "string" || !token) return null;
    return ledger(this.env).tokenName(token);
  }

  async operations(): Promise<MenuEntry[]> {
    return described();
  }

  /** The bound Worker vouches for `onBehalf.machine` (it resolved the caller's bot token with `machineToken`); the
   * ledger records the call under that machine, exactly as if the machine had called over HTTP with its own token. */
  async call(operation: string, task: Record<string, unknown>, onBehalf: OnBehalf, caller: RpcCaller, redeem: string | null): Promise<CallOutcome> {
    const ran = await runCall(this.env, this.ctx, origin(this.env, null), operation, task, onBehalf, caller, redeem);
    return ran.outcome;
  }

  async decision(id: string, machine: string): Promise<Decided | null> {
    // found = id.startsWith("t_") ? ledger.ticket(id) : ledger.grant(id)
    // return found && found.token === machine ? { id, status: found.status } : null
    throw new Error("not implemented");
  }

  async requestGrant(ask: GrantAsk, onBehalf: OnBehalf, caller: RpcCaller): Promise<GrantAnswer> {
    // problem = grantRequestProblem(ask.capUsd, ask.basis, []) -> throw
    // { grant, runToken } = ledger.requestGrant(onBehalf.machine, ask.run, ask.label, ask.capUsd, ask.basis, [], onBehalf.session)
    // approveUrl = `${origin(env, null)}/approve/grant/${grant.id}`
    // ctx.waitUntil(announce(env, { kind: "grant", grant: grant.id, machine, session, label, capUsd, approveUrl }))
    throw new Error("not implemented");
  }

  async spending(range: SpendRange): Promise<Spending> {
    return spending(this.env, range);
  }
}
