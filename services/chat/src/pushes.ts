// The devices that hear from Bucky while it is closed there: browsers by Web Push, and Bucky's own apps on Apple devices,
// whose notices also take themselves back once the owner saw them elsewhere.
import { type AppleDevice, type AppleKey, sendApple } from "./apns";
import type { Notice } from "./computerwire";
import type { Env } from "./env";
import type { TabId } from "./model";
import { type PushSubscription, sendPush, type Vapid } from "./webpush";

export const PUSHES_TABLE = `CREATE TABLE IF NOT EXISTS push_subs (endpoint TEXT PRIMARY KEY, p256dh TEXT NOT NULL, auth TEXT NOT NULL, device TEXT NOT NULL, at INTEGER NOT NULL)`;

/** A notice, with the parts that an app shows in its own way. */
export interface ToldNotice extends Notice {
  account: string;
  openOnly: boolean;
  /** The bot, and what the chat is about: the notice's title in two. */
  name: string;
  about?: string;
  /** What settles it, each in one tap. */
  answers?: string[];
}

/** The message that a notice is of. */
interface Place {
  tab: TabId;
  id: number;
}

type Device = { endpoint: string; p256dh: string; auth: string; topic: string | null; device: string; session: string | null };

export class Pushes {
  private readonly ctx: DurableObjectState;
  private readonly sql: SqlStorage;
  private readonly env: Env;
  private listed: number | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    this.ctx = ctx;
    this.sql = ctx.storage.sql;
    this.env = env;
  }

  /** Kept until its push service says that it is gone, or its owner signs out there. */
  add(to: PushSubscription | AppleDevice, device: string, session: string, now: number): void {
    const { p256dh, auth, topic } = "topic" in to ? { p256dh: "", auth: "", topic: to.topic } : { ...to, topic: null };
    this.sql.exec(
      `INSERT INTO push_subs (endpoint, p256dh, auth, topic, device, at, session) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth, topic = excluded.topic, device = excluded.device, session = excluded.session`,
      to.endpoint, p256dh, auth, topic, device, now, session,
    );
  }

  remove(endpoint: string): void {
    this.sql.exec("DELETE FROM push_subs WHERE endpoint = ?", endpoint);
  }

  signedOut(session: string): void {
    this.sql.exec("DELETE FROM push_subs WHERE session = ?", session);
  }

  devices(): { name: string; session: string | null }[] {
    return this.sql.exec<{ name: string; session: string | null }>("SELECT device AS name, session FROM push_subs ORDER BY at").toArray();
  }

  /** `listed`: how many things the Inbox lists now. `only`: the sign-ins of the devices to tell. */
  tell({ account, openOnly, name, about, answers, ...notice }: ToldNotice, of: Place, listed: number, only?: ReadonlySet<string>): void {
    const alert = { title: name, ...(about && { subtitle: about }), body: notice.body };
    const toApps = {
      aps: { alert, sound: "default", badge: listed, "thread-id": placeOf(notice.url), ...(!openOnly && { category: "chat" }), "mutable-content": 1 },
      account, bot: notice.bot, url: notice.url, ...(openOnly && { openOnly }), ...(answers?.length && { answers }),
    };
    const isTold = ({ session }: Device) => !only || (session !== null && only.has(session));
    const devices = this.all();
    for (const device of devices) {
      if (!isTold(device)) this.count(device, listed);
      else if (device.topic) this.toApp(device, toApps, notice.tag);
      else this.toBrowser(device, notice);
    }
    if (devices.some((device) => device.topic && isTold(device))) this.sql.exec("UPDATE tabs SET told = ? WHERE id = ?", of.id, of.tab);
    this.showing(listed);
  }

  /** The Inbox lists another number of things. A notice sent in the same moment says so itself. */
  counted(listed: number): void {
    if (this.listed === null) this.ctx.waitUntil(Promise.resolve().then(() => this.recount()));
    this.listed = listed;
  }

  private recount(): void {
    const listed = this.listed;
    this.listed = null;
    if (listed !== null && listed !== this.shown()) this.refresh(listed);
  }

  /** The owner saw a chat through this message on the device `by`, so the others need not show their notices of it. */
  seen({ tab, id }: Place, url: string, listed: number, by?: string): void {
    if (this.sql.exec("UPDATE tabs SET told = NULL WHERE id = ? AND told <= ?", tab, id).rowsWritten) this.refresh(listed, { seen: { place: placeOf(url), through: id } }, by);
  }

  private refresh(listed: number, more: object = {}, except?: string): void {
    for (const device of this.all()) if (!(except && device.session === except)) this.count(device, listed, more);
    this.showing(listed);
  }

  private count(device: Device, listed: number, more: object = {}): void {
    if (device.topic) this.toApp(device, { aps: { badge: listed, "content-available": 1 }, ...more });
  }

  private shown(): number {
    return Number(this.sql.exec("SELECT value FROM settings WHERE key = 'push_badge'").toArray()[0]?.value ?? 0);
  }

  private showing(listed: number): void {
    this.sql.exec("INSERT OR REPLACE INTO settings (key, value) VALUES ('push_badge', ?)", String(listed));
  }

  private all(): Device[] {
    return this.sql.exec<Device>("SELECT endpoint, p256dh, auth, topic, device, session FROM push_subs").toArray();
  }

  private toBrowser(device: Device, notice: Notice): void {
    const { VAPID_PUBLIC_KEY: publicKey, VAPID_PRIVATE_KEY: privateKey, APP_ORIGIN: subject } = this.env;
    if (!publicKey || !privateKey || !subject) return;
    const vapid: Vapid = { publicKey, privateKey, subject };
    this.send(device, sendPush(device, notice, vapid).then((status) => (status < 300 ? null : { status, gone: status === 404 || status === 410 })));
  }

  private toApp(device: Device, payload: object, together?: string): void {
    const key = appleKey(this.env);
    if (key) this.send(device, sendApple({ endpoint: device.endpoint, topic: device.topic! }, payload, key, together));
  }

  private send(device: Device, sent: Promise<{ status: number; gone: boolean; reason?: string } | null>): void {
    this.ctx.waitUntil(
      sent
        .then((refused) => {
          if (refused?.gone) this.remove(device.endpoint);
          else if (refused) console.log(JSON.stringify({ "event.name": "chat.push_refused", status: refused.status, reason: refused.reason, device: device.device }));
        })
        .catch((error: Error) => console.log(JSON.stringify({ "event.name": "chat.push_failed", message: error.message }))),
    );
  }
}

export function appleKey({ APNS_KEY: pem, APNS_KEY_ID: id, APNS_TEAM_ID: team }: Env): AppleKey | null {
  return pem && id && team ? { pem, id, team } : null;
}

function placeOf(url: string): string {
  return url.split("?", 1)[0]!;
}
