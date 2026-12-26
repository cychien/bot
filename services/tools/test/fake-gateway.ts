import { legacyIdentity } from "../../gateway/src/identity";
// A stand-in for the gateway's `GatewayRpc`, for the specs and for `wrangler dev`: a small menu, bot tokens, tickets and
// grants the test decides, and a count of every call that reached the "provider". State lives in one Durable Object so the
// entrypoint, the control routes, and every isolate see the same ledger.
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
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
  Spending,
} from "../../gateway/src/contract";
import type { ProgramPermit } from "../../gateway/src/meter";

interface FakeEnv {
  FAKE: DurableObjectNamespace<FakeLedger>;
}

const TOKENS: Readonly<Record<string, string>> = { "bot-laptop": "laptop", "bot-sprite": "sprite" };

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const param = (name: string, required: boolean, description: string) => ({ name, required, description });

const MENU: MenuEntry[] = [
  { name: "user-data", provider: "dataforseo", method: "GET", summary: "The account's balance", pricing: "free", params: [] },
  {
    name: "keyword-ideas",
    provider: "dataforseo",
    method: "POST",
    summary: "Keyword ideas related to seed keywords",
    pricing: "0.01 USD per task",
    params: [param("keywords", true, "a list of 1 to 200 keywords"), param("limit", false, "an integer from 1 to 1000")],
  },
  { name: "serp", provider: "dataforseo", method: "POST", summary: "One results page", pricing: "0.002 USD per task", params: [param("keyword", true, "a keyword")] },
  { name: "ranked-keywords", provider: "dataforseo", method: "POST", summary: "A large list", pricing: "free", params: [param("chars", true, "how many characters")] },
  { name: "search-intent", provider: "dataforseo", method: "POST", summary: "Intent of keywords", pricing: "free", params: [param("keywords", true, "a list")] },
  { name: "gsc-sites", provider: "google", method: "GET", summary: "Search Console sites", pricing: "free", params: [] },
];

const PAID: Readonly<Record<string, number>> = { "keyword-ideas": 0.01, serp: 0.002 };

interface Ticket {
  id: string;
  machine: string;
  hash: string;
  operation: string;
  status: Decided["status"];
}

interface Grant {
  id: string;
  machine: string;
  runToken: string;
  status: Decided["status"];
}

export interface Recorded {
  operation: string;
  task: Record<string, unknown>;
  onBehalf: OnBehalf;
  caller: RpcCaller;
  redeem: string | null;
  outcome: CallOutcome["kind"];
}

export interface FakeState {
  /** Calls that reached the provider (an upstream request was sent), by operation. */
  ran: Record<string, number>;
  calls: Recorded[];
  machineTokenCalls: number;
  /** Live bot tokens, token to machine name. */
  tokens: Record<string, string>;
  tickets: Ticket[];
  lastPendingDecision?: string;
  grants: Grant[];
  /** The programs counted, and what the count is refused with. */
  programs: { machine: string; program: string }[];
  noTime: string | null;
}

const fresh = (): FakeState => ({ ran: {}, calls: [], machineTokenCalls: 0, tokens: { ...TOKENS }, tickets: [], grants: [], programs: [], noTime: null });

const ORIGIN = "https://gateway.test";

export class FakeLedger extends DurableObject {
  private state: FakeState = fresh();

  reset(): void {
    this.state = fresh();
  }

  snapshot(): FakeState {
    return this.state;
  }

  machineToken(token: string): string | null {
    this.state.machineTokenCalls += 1;
    return this.state.tokens[token] ?? null;
  }

  /** As the gateway's revoke: the machine's tokens stop, its open grants end, its open tickets expire. */
  revoke(machine: string): void {
    for (const [token, name] of Object.entries(this.state.tokens)) if (name === machine) delete this.state.tokens[token];
    for (const g of this.state.grants) if (g.machine === machine && (g.status === "pending" || g.status === "active")) g.status = "ended";
    for (const t of this.state.tickets) if (t.machine === machine && (t.status === "pending" || t.status === "approved")) t.status = "expired";
  }

  issue(token: string, machine: string): void {
    this.state.tokens[token] = machine;
  }

  program({ machine }: OnBehalf, program: string): ProgramPermit {
    this.state.programs.push({ machine, program });
    return this.state.noTime === null ? { ok: true } : { ok: false, reason: "plan_limit", message: this.state.noTime, resetsAt: Date.UTC(2027, 0, 1) };
  }

  useUpTime(message: string): void {
    this.state.noTime = message;
  }

  private async holds(onBehalf: OnBehalf): Promise<boolean> {
    for (const [token, name] of Object.entries(this.state.tokens)) {
      if (name === onBehalf.machine && (await sha256(token)) === onBehalf.credential) return true;
    }
    return false;
  }

  decide(id: string, status: Decided["status"]): boolean {
    const found = [...this.state.tickets, ...this.state.grants].find((t) => t.id === id);
    if (found) found.status = status;
    return Boolean(found);
  }

  decision(id: string, machine: string): Decided | null {
    const found = [...this.state.tickets, ...this.state.grants].find((t) => t.id === id && t.machine === machine);
    if (found?.status === "pending") this.state.lastPendingDecision = id;
    return found ? { id, status: found.status } : null;
  }

  async requestGrant(ask: GrantAsk, onBehalf: OnBehalf): Promise<GrantAnswer> {
    if (!(await this.holds(onBehalf))) throw new Error("unauthorized: the bot token this grant was asked with is revoked");
    const id = `g_${this.state.grants.length + 1}`;
    const runToken = `run_${this.state.grants.length + 1}`;
    this.state.grants.push({ id, machine: onBehalf.machine, runToken, status: "pending" });
    return { grant: id, runToken, status: "pending", approveUrl: `${ORIGIN}/approve/${id}?cap=${ask.capUsd}` };
  }

  async call(operation: string, task: Record<string, unknown>, onBehalf: OnBehalf, caller: RpcCaller, redeem: string | null): Promise<CallOutcome> {
    const outcome: CallOutcome = (await this.holds(onBehalf))
      ? this.decideCall(operation, task, onBehalf, redeem)
      : { kind: "refused", error: "unauthorized", message: "The bot token this call came with is revoked; nothing ran.", problems: [] };
    this.state.calls.push({ operation, task, onBehalf, caller, redeem, outcome: outcome.kind });
    if (outcome.kind === "done" || outcome.kind === "uncertain") this.state.ran[operation] = (this.state.ran[operation] ?? 0) + 1;
    return outcome;
  }

  private decideCall(operation: string, task: Record<string, unknown>, onBehalf: OnBehalf, redeem: string | null): CallOutcome {
    const entry = MENU.find((e) => e.name === operation);
    if (!entry) return { kind: "refused", error: "unknown_operation", message: `No operation ${operation}.`, problems: [] };
    const missing = entry.params.filter((p) => p.required && !(p.name in task)).map((p) => `${p.name}: ${p.description}`);
    if (missing.length > 0) return { kind: "refused", error: "invalid_params", message: `Bad parameters for ${operation}`, problems: missing };
    const ran = (this.state.ran[operation] ?? 0) + 1;
    if (operation === "search-intent") {
      return { kind: "uncertain", charge: `c_${ran}`, operation, estimateUsd: 0.001, message: "The provider may have run search-intent; do not repeat it unchecked." };
    }
    const done = (via: "free" | "grant" | "ticket", body: unknown): CallOutcome => ({
      kind: "done",
      ok: true,
      status: 200,
      body,
      charge: `c_${operation}_${ran}`,
      via,
      estimateUsd: PAID[operation] ?? 0,
      chargedUsd: PAID[operation] ?? 0,
    });
    if (operation === "ranked-keywords") return done("free", "k".repeat(Number(task.chars)));
    const price = PAID[operation];
    if (price === undefined) return done("free", { operation, task, n: ran });
    const hash = JSON.stringify([operation, task]);
    if (redeem !== null) {
      const ticket = this.state.tickets.find((t) => t.id === redeem);
      if (!ticket || ticket.status !== "approved" || ticket.machine !== onBehalf.machine || ticket.hash !== hash) {
        return { kind: "refused", error: "ticket_mismatch", message: `Ticket ${redeem} does not cover this request.`, problems: [] };
      }
      ticket.status = "used";
      return done("ticket", { operation, task, n: ran });
    }
    const grant = this.state.grants.find((g) => g.runToken === onBehalf.runToken && g.status === "active");
    if (grant) return done("grant", { operation, task, n: ran });
    const denied = this.state.tickets.find((t) => t.hash === hash && t.machine === onBehalf.machine && t.status === "denied");
    if (denied) return { kind: "denied", ticket: denied.id, operation, message: `The owner denied ${operation}.` };
    const id = `t_${this.state.tickets.length + 1}`;
    this.state.tickets.push({ id, machine: onBehalf.machine, hash, operation, status: "pending" });
    return {
      kind: "held",
      ticket: id,
      operation,
      priceUsd: price,
      approveUrl: `${ORIGIN}/approve/${id}`,
      grant: null,
      message: `${operation} costs ${price} USD and waits for the owner's passkey.`,
    };
  }
}

function ledger(env: FakeEnv): DurableObjectStub<FakeLedger> {
  return env.FAKE.get(env.FAKE.idFromName("fake"));
}

type ToolsGateway = Pick<GatewayContract, "installationToken" | "machineToken" | "operations" | "call" | "decision" | "requestGrant" | "spending" | "countToolProgram">;

export class GatewayRpc extends WorkerEntrypoint<FakeEnv> implements ToolsGateway {
  async installationToken(_repo: string, _access: Access, _caller: RpcCaller): Promise<Minted | Refusal> {
    return { status: 503, error: "not_configured", message: "The fake gateway mints no GitHub tokens." };
  }

  async identify(token: string) {
    const name = await this.machineToken(token);
    return name ? legacyIdentity(name) : null;
  }

  async machineToken(token: string): Promise<string | null> {
    return ledger(this.env).machineToken(token);
  }

  async operations(): Promise<MenuEntry[]> {
    return MENU;
  }

  async call(operation: string, task: Record<string, unknown>, onBehalf: OnBehalf, caller: RpcCaller, redeem: string | null): Promise<CallOutcome> {
    return ledger(this.env).call(operation, task, onBehalf, caller, redeem);
  }

  async decision(id: string, machine: string): Promise<Decided | null> {
    return ledger(this.env).decision(id, machine);
  }

  async requestGrant(ask: GrantAsk, onBehalf: OnBehalf, _caller: RpcCaller): Promise<GrantAnswer> {
    return ledger(this.env).requestGrant(ask, onBehalf);
  }

  async spending(): Promise<Spending> {
    return { spentUsd: 0, byVia: { grant: 0, ticket: 0 }, grants: [] };
  }

  async countToolProgram(onBehalf: OnBehalf, program: string): Promise<ProgramPermit> {
    return ledger(this.env).program(onBehalf, program);
  }

  async useUpTime(message: string): Promise<void> {
    await ledger(this.env).useUpTime(message);
  }

  async reset(): Promise<void> {
    await ledger(this.env).reset();
  }

  async snapshot(): Promise<FakeState> {
    return ledger(this.env).snapshot();
  }

  /** Stands in for the owner's passkey: approved, denied, or expired; `active` for a grant. */
  async settle(id: string, status: Decided["status"]): Promise<boolean> {
    return ledger(this.env).decide(id, status);
  }

  async revoke(machine: string): Promise<void> {
    await ledger(this.env).revoke(machine);
  }

  async issue(token: string, machine: string): Promise<void> {
    await ledger(this.env).issue(token, machine);
  }
}

/** Control routes for a local run: `POST /decide/<id>/<status>`, `GET /state`, `POST /reset`. */
export default {
  async fetch(request: Request, env: FakeEnv): Promise<Response> {
    const [, route, id, status] = new URL(request.url).pathname.split("/");
    const fake = ledger(env);
    if (route === "state") return Response.json(await fake.snapshot());
    if (request.method === "POST" && route === "reset") return Response.json(await fake.reset());
    if (request.method === "POST" && route === "decide" && id && status) {
      return Response.json({ decided: await fake.decide(id, status as Decided["status"]) });
    }
    return new Response("not found", { status: 404 });
  },
} satisfies ExportedHandler<FakeEnv>;
