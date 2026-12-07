// What the gateway may tell chat, over its `NOTICES` service binding, and the land relay, over its `CHAT` binding (both
// phase 2). Only the account owner can deploy those bindings, as with the gateway's own `GatewayRpc`.
import { WorkerEntrypoint } from "cloudflare:workers";
import type { Notice, NoticeSink } from "../../gateway/src/contract";
import type { LandWorkSink } from "../../relay/src/env";
import type { Env } from "./env";
import { desk } from "./desk";
import { PHASE } from "./phase";

export class ChatRpc extends WorkerEntrypoint<Env> implements NoticeSink, LandWorkSink {
  async notice(notice: Notice): Promise<void> {
    if (PHASE !== 2) return;
    await desk(this.env).notice(notice);
  }

  async landWork(repos: string[]): Promise<void> {
    if (PHASE !== 2) return;
    await desk(this.env).landWork(repos);
  }
}
