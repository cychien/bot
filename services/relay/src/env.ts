import type { GatewayContract } from "../../gateway/src/contract";
import type { RepoHub } from "./hub";
import type { Inbox } from "./inbox";

export interface Env {
  REPO_HUB: DurableObjectNamespace<RepoHub>;
  INBOX: DurableObjectNamespace<Inbox>;
  /** The skills gateway's `GatewayRpc` entrypoint: the only way the relay gets a GitHub token or checks a machine's. */
  GATEWAY: GatewayContract;
  GITHUB_WEBHOOK_SECRET?: string;
}

export interface RepoName {
  owner: string;
  name: string;
}

export const slug = (repo: RepoName) => `${repo.owner}/${repo.name}`;
