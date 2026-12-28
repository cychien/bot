// What the gateway may tell chat, over its `NOTICES` service binding, and the land relay, over its `CHAT` binding. Only the account owner can deploy those bindings, as with the gateway's own `GatewayRpc`.
import { FOUNDER, type AccountId, type BotId } from "../../gateway/src/identity";
import type { AccountData, Generation, HoursNotice, IdleAnswer, MachineSink, PagesClosed, SpaceNotice } from "../../gateway/src/machine";
import { WorkerEntrypoint } from "cloudflare:workers";
import type { Notice, NoticeSink } from "../../gateway/src/contract";
import type { AddressKind, Arrival, CodingEvent, ConnectionHealth, ConnectionId, ConnectionSink, ConnectionView, ConnectorEvent, ConnectorId, EventSink, Received, Triggered } from "../../gateway/src/connector";
import type { LandReview, LandWorkSink } from "../../relay/src/env";
import type { Env } from "./env";
import { deskOf } from "./desk";

export class ChatRpc extends WorkerEntrypoint<Env> implements NoticeSink, MachineSink, LandWorkSink, EventSink, ConnectionSink {
  async notice(notice: Notice, account: AccountId = FOUNDER): Promise<void> {
    await deskOf(this.env, account).notice(notice);
  }

  async confirmIdle(account: AccountId, bot: BotId, generation: Generation): Promise<IdleAnswer> {
    return deskOf(this.env, account).confirmIdle(bot, generation);
  }

  async machineState(account: AccountId, bot: BotId, state: Parameters<MachineSink["machineState"]>[2]): Promise<void> {
    await deskOf(this.env, account).machineState(bot, state);
  }

  async hoursBack(account: AccountId): Promise<void> {
    await deskOf(this.env, account).hoursBack();
  }

  async pagesClosed(account: AccountId, bot: BotId, why: PagesClosed): Promise<void> {
    await deskOf(this.env, account).pagesClosed(bot, why);
  }

  async hoursNotice(account: AccountId, bot: BotId, notice: HoursNotice): Promise<void> {
    await deskOf(this.env, account).hoursNotice(bot, notice);
  }

  async accountData(account: AccountId): Promise<AccountData> {
    const { createdAt, filesBytes } = await deskOf(this.env, account).accountData();
    return { bots: Object.keys(createdAt), filesBytes };
  }

  async spaceNotice(account: AccountId, bot: BotId, notice: SpaceNotice): Promise<void> {
    await deskOf(this.env, account).spaceNotice(bot, notice);
  }

  async usesFast(account: AccountId, bot: BotId, pace: number): Promise<void> {
    await deskOf(this.env, account).usesFast(bot, pace);
  }

  async landWork(repos: string[], account: AccountId = FOUNDER): Promise<void> {
    await deskOf(this.env, account).landWork(repos);
  }

  async landReview(reviews: LandReview[], account: AccountId = FOUNDER): Promise<void> {
    await deskOf(this.env, account).landReview(reviews);
  }

  async coding(account: AccountId, bot: BotId, event: CodingEvent): Promise<boolean | "busy"> {
    return deskOf(this.env, account).coding(bot, event);
  }

  async unattended(account: AccountId, bot: BotId, session: string): Promise<string | null> {
    return deskOf(this.env, account).unattended(bot, session);
  }

  async mustAsk(account: AccountId, bot: BotId, session: string | null): Promise<boolean> {
    return deskOf(this.env, account).mustAsk(bot, session);
  }

  async trigger(account: AccountId, events: ConnectorEvent[]): Promise<Triggered[]> {
    return deskOf(this.env, account).trigger(events);
  }

  async received(account: AccountId, kind: AddressKind, address: string, arrival: Arrival | null): Promise<Received> {
    return deskOf(this.env, account).received(kind, address, arrival);
  }

  async connectionChanged(account: AccountId, bot: BotId, connection: ConnectionView | null, id: ConnectionId): Promise<void> {
    await deskOf(this.env, account).connectionChanged(bot, connection, id);
  }

  async connectionStands(account: AccountId, bot: BotId, id: ConnectionId, health: ConnectionHealth): Promise<boolean> {
    return deskOf(this.env, account).connectionStands(bot, id, health);
  }

  async ownerSignedIn(account: AccountId, provider: ConnectorId, login: string | null): Promise<void> {
    await deskOf(this.env, account).ownerSignedIn(provider, login);
  }
}
