import type { AccountId } from "../../gateway/src/identity";
import type { GatewayContract } from "../../gateway/src/contract";
import type { RepoHub } from "./hub";
import type { Inbox } from "./inbox";

export interface Env {
  REPO_HUB: DurableObjectNamespace<RepoHub>;
  INBOX: DurableObjectNamespace<Inbox>;
  /** The gateway's `GatewayRpc` entrypoint: the only way the relay gets a GitHub token or checks a machine's. */
  GATEWAY: GatewayContract;
  /** chat's `ChatRpc` entrypoint: told which repositories have land work, so the Desk wakes the Sprite that holds
   * them, and which pull requests wait for the owner's review. Unbound, the inbox still serves the laptop's runner. */
  CHAT?: LandWorkSink;
  GITHUB_WEBHOOK_SECRET?: string;
  LAND_GITHUB_WEBHOOK_SECRET?: string;
}

/** What the inbox tells chat. `repos` is lowercase `owner/name`, each once; calling again with the same repos is harmless. */
export interface LandWorkSink {
  landWork(repos: string[], account?: AccountId): Promise<void>;
  /** Pull requests that became held for the owner's review, or stopped being held, as the relay's read saw them. */
  landReview(reviews: LandReview[], account?: AccountId): Promise<void>;
}

/** `held`: land/policy waits for the owner's review of this head; the others end that wait. `preview` is the preview
 * link `preview/boot` reported, when it reported one. */
export interface LandReview {
  repo: string;
  number: number;
  title: string;
  url: string;
  preview: string | null;
  state: "held" | "merged" | "closed" | "parked";
}

export interface RepoName {
  owner: string;
  name: string;
}

export const slug = (repo: RepoName) => `${repo.owner}/${repo.name}`;
