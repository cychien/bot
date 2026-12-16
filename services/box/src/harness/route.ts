// Where a turn goes, as one pure decision the supervisor applies. A session has at most one live process, on one
// harness; moving it closes that process and opens the other harness's, resumed from that harness's own native session
// when this machine has one.
import type { Handoff, HarnessId } from "../../../chat/src/wire.ts";

/** What the supervisor knows of an idle session when a turn for it arrives. */
export interface SessionState {
  /** The harness of the session's live process, if it has one. */
  live: HarnessId | null;
  /** The harnesses this machine holds a native session of it on. */
  natives: ReadonlySet<HarnessId>;
}

export type Route =
  /** The live process is the right one. */
  | { kind: "send" }
  /** Open the target, resuming its native session or starting one, then send. */
  | { kind: "open"; resume: boolean }
  /** The live process is another harness's: close it (letting its background work finish), then open the target. */
  | { kind: "switch" }
  /** The target would start the conversation with nothing of it: ask the Desk to send the turn again with a seed. */
  | { kind: "reseed" };

/**
 *   live on target                                         -> send
 *   target has no native, the turn carries no seed, and
 *     the conversation is not new                          -> reseed   (a machine that lost it, or a first move here)
 *   live on another harness                                -> switch
 *   otherwise                                              -> open
 */
export function route(state: SessionState, target: HarnessId, handoff: Handoff | null, fresh: boolean): Route {
  if (state.live === target) return { kind: "send" };
  if (!state.natives.has(target) && handoff?.kind !== "seed" && (!fresh || state.natives.size > 0)) return { kind: "reseed" };
  if (state.live !== null) return { kind: "switch" };
  return { kind: "open", resume: state.natives.has(target) };
}
