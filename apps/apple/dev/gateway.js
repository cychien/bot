import fake, { GatewayRpc as Fake } from "../../../services/chat/test/fakes/gateway.js";

// The specs' gateway only has machines once a spec gives it some.
await new Fake({ waitUntil() {} }, {}).usePool({ wake: { kind: "waking", generation: 1 } });

const HOUR = 3600;
const GB = 1024 ** 3;
let polls = 0;
/** Somebody who signed in for the first time. */
const NEWCOMER = "cs2.anewcomeranewcom.phonephonephonephonephonephone22";
const newcomersLogins = [];
/** Bots named "Unlucky" whose first computer already failed. */
const hadBadLuck = new Set();

/** An account in the middle of its month, and a ChatGPT that says yes at the second question. */
export class GatewayRpc extends Fake {
  async clientSession(token) {
    return token === NEWCOMER ? { id: "s_new", device: "iPhone" } : super.clientSession(token);
  }

  async modelSettings(token) {
    return token === NEWCOMER ? { logins: newcomersLogins, defaults: {}, bots: {} } : super.modelSettings(token);
  }

  async addModelKey(token, provider, value) {
    if (token !== NEWCOMER) return super.addModelKey(token, provider, value);
    const login = { id: `ml_${provider}`, provider, kind: "subscription", label: "Claude subscription", state: "ok", createdAt: Date.now() };
    newcomersLogins.push(login);
    return login;
  }

  async plan(...asked) {
    const use = (bot, hours, on, cloud = 0) => ({ bot, seconds: hours * HOUR, onSeconds: on * HOUR, cloudSeconds: cloud * HOUR, parts: null });
    return {
      ...(await super.plan(...asked)),
      plan: "plus", name: "Plus", beta: true, periodEnd: Date.now() + 12 * 86_400_000, usedSeconds: 41.35 * HOUR, includedSeconds: 80 * HOUR, running: 5, bots: 20,
      forecast: { runsOutAt: null },
      byBot: [use("seo", 26.5, 17.2, 0.4), use("brew-site", 13.6, 9.1), use("gone", 1.25, 1)],
      space: { bytes: 8.4 * GB, includedBytes: 25 * GB, seconds: 0, countsFrom: null },
      offers: { plus: false, manage: false },
    };
  }

  /** Under the name that server.mjs starts its bot by. */
  async placeMachine(account, bot, preferred, ...rest) {
    return super.placeMachine(account, bot, `bot-${bot}`, ...rest);
  }

  async makeMachine(account, bot, machine, spec, ...rest) {
    if (/^unlucky/i.test(spec.name) && !hadBadLuck.has(bot)) {
      hadBadLuck.add(bot);
      return { error: "unavailable", message: "No computer is free right now." };
    }
    return super.makeMachine(account, bot, machine, spec, ...rest);
  }

  async addModelSignIn(token, provider, step) {
    if ("start" in step) {
      polls = 0;
      return { pending: { code: "KXTD-90412", url: "http://127.0.0.1:8797/__dev/service?of=chatgpt&bot=", poll: "p1", interval: 5 } };
    }
    if (++polls < 2) return { waiting: true };
    return Object.assign(await this.addModelKey(token, provider, "sk-chatgpt"), { id: "ml_3", kind: "subscription", label: "ChatGPT (ana@example.com)" });
  }
}

export default fake;
