// The gateway's GatewayRpc as chat sees it: bot tokens named after Sprites (which a spec may revoke), and a fixed
// day of spending.
import { WorkerEntrypoint } from "cloudflare:workers";

const TOKENS = { "bot-brew": "brew-site", "bot-seo": "seo", "bot-laptop": "laptop", "bot-garden-token": "bot-garden" };
// Bot ids whose make or delete the fake refuses, and every call it took.
const refuse = new Set();
const botCalls = [];
const revoked = new Set();
const sessions = new Map([["cs_phone", "iPhone Safari"]]);

export class GatewayRpc extends WorkerEntrypoint {
  async machineToken(token) {
    return revoked.has(token) ? null : (TOKENS[token] ?? null);
  }

  async clientEnrollOptions(site, code) {
    return code === "GOODCODE" ? { challengeId: "ch_enroll", options: { rp: { id: site.rpID } } } : { error: "That code is wrong or expired." };
  }

  async clientEnroll(site, challengeId, response, device) {
    if (challengeId !== "ch_enroll" || response?.ok !== true) return { error: "The passkey could not be verified." };
    sessions.set("cs_enrolled", device);
    return { session: "cs_enrolled" };
  }

  async clientSignInOptions(site) {
    return { challengeId: "ch_sign_in", options: { rpId: site.rpID } };
  }

  async clientSignIn(site, challengeId, response, device) {
    if (challengeId !== "ch_sign_in" || response?.ok !== true) return { error: "That passkey is not registered with this gateway." };
    sessions.set("cs_signed_in", device);
    return { session: "cs_signed_in" };
  }

  async clientSession(token) {
    return sessions.has(token) ? { id: "s_" + token, device: sessions.get(token) } : null;
  }

  async clientSignOut(token) {
    sessions.delete(token);
  }

  /** Spec controls, not part of the gateway's contract. */
  async endSession(token) {
    sessions.delete(token);
  }

  async revoke(token) {
    revoked.add(token);
  }

  async decisionOptions(site, id, decision) {
    if (!/^[tg]_/.test(id)) return { error: `There is no request ${id}.` };
    return { challengeId: `ch_${id}_${decision}`, options: { rpId: site.rpID } };
  }

  async decide(site, id, challengeId, response) {
    botCalls.push(["decide", id, challengeId]);
    if (response?.ok !== true) return { error: "The passkey did not verify you." };
    return { status: challengeId.endsWith("_approve") ? "approved" : "denied" };
  }

  async makeBot(id, job) {
    botCalls.push(["make", id, job]);
    return refuse.has(`make:${id}`) ? { error: "forking the template: quota_exceeded" } : { ok: true };
  }

  async deleteBot(id) {
    botCalls.push(["delete", id]);
    return refuse.has(`delete:${id}`) ? { error: "deleting the Sprite: Sprites answered 500" } : { ok: true };
  }

  async refuseBots(keys) {
    refuse.clear();
    for (const key of keys) refuse.add(key);
  }

  async bots() {
    return botCalls;
  }

  async restore() {
    refuse.clear();
    botCalls.length = 0;
    revoked.clear();
    sessions.clear();
    sessions.set("cs_phone", "iPhone Safari");
  }

  async spending() {
    return {
      spentUsd: 0.52,
      byVia: { grant: 0.4, ticket: 0.12 },
      grants: [
        { id: "g_1", status: "active", capUsd: 5, spentUsd: 0.4 },
        { id: "g_0", status: "ended", capUsd: 1, spentUsd: 1 },
      ],
    };
  }
}

export default { fetch: () => new Response(null, { status: 404 }) };
