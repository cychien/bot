// What the gateway may tell chat, over its `NOTICES` service binding (phase 2). Only the account owner can deploy that
// binding, as with the gateway's own `GatewayRpc`.
import { WorkerEntrypoint } from "cloudflare:workers";
import type { Notice, NoticeSink } from "../../gateway/src/contract";
import type { Env } from "./env";
import { desk } from "./desk";
import { PHASE } from "./phase";

export class ChatRpc extends WorkerEntrypoint<Env> implements NoticeSink {
  async notice(notice: Notice): Promise<void> {
    if (PHASE !== 2) return;
    await desk(this.env).notice(notice);
  }
}
