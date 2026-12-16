// What the gateway may tell chat, over its `NOTICES` service binding, and the land relay, over its `CHAT` binding. Only the account owner can deploy those bindings, as with the gateway's own `GatewayRpc`.
import { FOUNDER, type AccountId } from "../../gateway/src/identity";
import { WorkerEntrypoint } from "cloudflare:workers";
import type { Notice, NoticeSink } from "../../gateway/src/contract";
import type { LandReview, LandWorkSink } from "../../relay/src/env";
import type { Env } from "./env";
import { deskOf } from "./desk";

export class ChatRpc extends WorkerEntrypoint<Env> implements NoticeSink, LandWorkSink {
  async notice(notice: Notice, account: AccountId = FOUNDER): Promise<void> {
    await deskOf(this.env, account).notice(notice);
  }

  async landWork(repos: string[], account: AccountId = FOUNDER): Promise<void> {
    await deskOf(this.env, account).landWork(repos);
  }

  async landReview(reviews: LandReview[], account: AccountId = FOUNDER): Promise<void> {
    await deskOf(this.env, account).landReview(reviews);
  }
}
