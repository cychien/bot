import type { GatewayContract } from "../../gateway/src/contract";
import type { RepoHub } from "./hub";
import type { Inbox } from "./inbox";

export interface Env {
  REPO_HUB: DurableObjectNamespace<RepoHub>;
  INBOX: DurableObjectNamespace<Inbox>;
  /** The gateway's `GatewayRpc` entrypoint: the only way the relay gets a GitHub token or checks a machine's. */
  GATEWAY: GatewayContract;
  /** chat's `ChatRpc` entrypoint: told which repositories have land work, so phase 2's Desk wakes the Sprite that
   * holds them. Unbound, the inbox still serves the laptop's runner. */
  CHAT?: LandWorkSink;
  GITHUB_WEBHOOK_SECRET?: string;
}

/** What the inbox tells chat. `repos` is lowercase `owner/name`, each once; calling again with the same repos is harmless. */
export interface LandWorkSink {
  landWork(repos: string[]): Promise<void>;
}

export interface RepoName {
  owner: string;
  name: string;
}

export const slug = (repo: RepoName) => `${repo.owner}/${repo.name}`;
