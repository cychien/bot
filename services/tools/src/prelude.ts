// The program the sandbox actually runs: the model's function, inside a wrapper that turns a gateway hold into Code
// Mode's durable pause. Pure string building, deterministic for a given (code, providers), so every replay pass of an
// execution runs the identical program and issues the identical sequence of connector calls.
//
// Code Mode defines each connector as a local binding of the sandbox's evaluate scope (not a property of globalThis)
// and splices the program into that scope. So the wrapper captures the raw bindings in an outer scope and shadows each
// provider in an inner one, where the model's code runs. Every method of a shadowed provider does:
//
//   got = await raw.method(task)                  connector call n: the gateway decides once (free, grant, ticket, hold)
//   if got.held:
//     waited = await approvals.wait(got.held)     call n+1, requiresApproval: the execution pauses here, durably
//     if !waited.approved: throw
//     got = await approvals.redeem({ held: got.held, task })
//                                                 call n+2, after approval: runs against exactly that ticket
//   got.denied | got.refused | got.uncertain | got.held -> throw new Error(message)
//   return got.done ?? got.stored
//
// On the replay after approval, call n returns its recorded hold (the gateway is not asked again, no second ticket),
// call n+1 runs its body (which checks the gateway's decision), and call n+2 runs for real, bound to the ticket the
// owner approved. A grant-covered or free call never pauses at all: one connector call, one gateway decision.
//
// The wrapper is ergonomics, not authority: the raw provider is out of the model's reach once shadowed, and the gateway
// refuses an unapproved call whatever asks.
import { normalizeCode } from "@cloudflare/codemode";

export const APPROVALS = "approvals";
export const RESULTS = "results";

/** The model's code wrapped for the given provider bindings. The code is normalized first (Code Mode accepts an arrow
 * function, statements, or one expression), so the wrapper always calls a function.
 *
 *   async () => {
 *     const __raw = { dataforseo, google, approvals };
 *     return await (async () => {
 *       const __hold = (name) => new Proxy({}, { get: (_, method) => async (task) => { ...as above... } });
 *       const dataforseo = __hold("dataforseo"), google = __hold("google");
 *       return await (${normalizeCode(code)})();
 *     })();
 *   }
 *
 * Providers are identifiers from the menu (checked /^[a-z][a-z0-9]*$/ before they get here), never model text. */
export function wrapProgram(code: string, providers: readonly string[]): string {
  throw new Error("not implemented");
}
