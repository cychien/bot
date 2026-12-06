// What the gateway offers another Worker over a service binding, and the types both sides speak. This file imports
// nothing, so a bound Worker (the land relay) imports its types without pulling the gateway's code into its build.
// `GatewayRpc` in rpc.ts implements `GatewayContract`, so a method changed on one side fails the other's typecheck.

export type Access = "read" | "write";
export type Level = "read" | "write";

/** What a caller gets back. `bot` is the App's login (`<slug>[bot]`), which land uses to know its own comments. */
export interface Minted {
  token: string;
  expires_at: string;
  bot: string;
  repo: string;
  access: Access;
  permissions: Readonly<Record<string, Level>>;
}

export type Refusal =
  | { status: 400; error: "invalid_params"; message: string }
  | { status: 404; error: "not_installed"; message: string }
  | { status: 409; error: "not_gated"; message: string }
  | { status: 502; error: "upstream_unreachable" | "upstream_error"; message: string }
  | { status: 503; error: "not_configured"; message: string };

/** The Workers allowed to bind the gateway, by the name their calls are recorded under. */
export type RpcCaller = "relay";

export interface GatewayContract {
  /** One installation token for one repository, decided exactly as `POST /v1/github/installation-token` decides it:
   * the same request check, the same two permission sets, the same gate check on every write. */
  installationToken(repo: string, access: Access, caller: RpcCaller): Promise<Minted | Refusal>;
  /** The name of the machine this token was issued to, or null when the gateway issued no such token or revoked it. */
  machineToken(token: string): Promise<string | null>;
}
