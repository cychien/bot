import type { GatewayContract } from "./contract";
import { FOUNDER, legacyIdentity, sessionAccount, type Identity, type SignedIn } from "./identity";

export async function resolveBot(gateway: GatewayContract, token: string): Promise<Identity | null> {
  try {
    return await gateway.identify(token);
  } catch (error) {
    if (!token.startsWith("sg_")) throw error;
    const name = await gateway.machineToken(token);
    return name ? legacyIdentity(name) : null;
  }
}

export async function founderMachine(gateway: GatewayContract, token: string): Promise<string | null> {
  if (token.startsWith("bk1.")) return null;
  const who = await resolveBot(gateway, token);
  return who?.account === FOUNDER ? who.legacyMachine ?? null : null;
}

/** A device's live session, in whichever account it signed in to. */
export async function clientDevice(gateway: GatewayContract, token: string): Promise<SignedIn | null> {
  const account = sessionAccount(token);
  if (!account) return null;
  try {
    const who = await gateway.signedIn(token);
    return who?.account === account ? who : null;
  } catch (error) {
    if (account !== FOUNDER) throw error;
    const device = await gateway.clientSession(token);
    return device && { account: FOUNDER, session: device.id, device: device.device };
  }
}
