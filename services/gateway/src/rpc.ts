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
import { grantRequestProblem, ledger } from "./ledger";
import { announce } from "./notices";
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
    const book = ledger(this.env);
    const found = id.startsWith("t_") ? await book.ticket(id) : id.startsWith("g_") ? await book.grant(id) : null;
    return found && found.token === machine ? { id: found.id, status: found.status as Decided["status"] } : null;
  }

  /** Throws when the ask is not one the owner could allow (the HTTP route's 400). */
  async requestGrant(ask: GrantAsk, onBehalf: OnBehalf, caller: RpcCaller): Promise<GrantAnswer> {
    const problem = grantRequestProblem(ask.capUsd, ask.basis, []);
    if (problem) throw new Error(`invalid_params: ${problem}`);
    if (typeof ask.run !== "string" || !ask.run.trim()) throw new Error("invalid_params: run must name the run");
    const label = typeof ask.label === "string" && ask.label.trim() ? ask.label.trim() : ask.run.trim();
    const asked = await ledger(this.env).requestGrant(onBehalf.machine, ask.run.trim(), label, ask.capUsd, ask.basis.trim(), [], onBehalf.session, onBehalf.credential);
    if (!asked) throw new Error("unauthorized: the bot token this grant was asked with is revoked");
    const { grant, runToken } = asked;
    const approveUrl = `${origin(this.env, null)}/approve/grant/${grant.id}`;
    const notice = { kind: "grant", grant: grant.id, machine: onBehalf.machine, session: onBehalf.session, label, capUsd: ask.capUsd, commands: 0, approveUrl } as const;
    this.ctx.waitUntil(announce(this.env, notice));
    console.log(JSON.stringify({ "event.name": "gateway.grant_requested", "gateway.token": onBehalf.machine, "gateway.caller": caller, "gateway.grant": grant.id }));
    return { grant: grant.id, runToken, status: "pending", approveUrl };
  }

  async spending(range: SpendRange): Promise<Spending> {
    return spending(this.env, range);
  }
}
