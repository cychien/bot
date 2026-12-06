// The program the sandbox actually runs: the model's function, inside a wrapper that turns a gateway hold into Code
// Mode's durable pause. Pure string building, deterministic for a given (code, providers), so every replay pass of an
// execution runs the identical program and issues the identical sequence of connector calls.
//
// Code Mode defines each connector as a local binding of the sandbox's evaluate scope (not a property of globalThis)
// and splices the program into that scope. So the wrapper captures the raw bindings in an outer scope and shadows each
// provider (and `approvals`) with parameters of the function the model's code runs in. Every method of a shadowed
// provider does:
//
//   got = await raw.method(task)                  connector call n: the gateway decides once (free, grant, ticket, hold)
//   if got.held:
//     waited = await approvals.wait(got.held)     call n+1, requiresApproval: the execution pauses here, durably
//     if !waited.approved: throw
//     got = await approvals.redeem({ held: got.held, task })
//                                                 call n+2, after approval: runs against exactly that ticket
//   got.denied | got.refused | got.uncertain | got.failed | got.held -> throw new Error(message)
//   return got.done, or got.stored
//
// On the replay after approval, call n returns its recorded hold (the gateway is not asked again, no second ticket),
// call n+1 runs its body (which checks the gateway's decision), and call n+2 runs for real, bound to the ticket the
// owner approved. A grant-covered or free call never pauses at all: one connector call, one gateway decision.
//
// Calls leave in program order, but their outcomes are settled one at a time in that same order. Code Mode numbers
// connector calls as they arrive, so without the queue two holds under Promise.all would reach `approvals.wait` in
// whichever order the gateway answered, and the replay could number them differently and diverge.
//
// The wrapper is ergonomics, not authority: the raw provider is out of the model's reach once shadowed, and the gateway
// refuses an unapproved call whatever asks.
import { normalizeCode } from "@cloudflare/codemode";

export const APPROVALS = "approvals";
export const RESULTS = "results";

const SETTLE = `async (got, task) => {
      if (got.held) {
        const held = got.held;
        const waited = await raw.${APPROVALS}.wait(held);
        if (!waited.approved) throw new Error(held.operation + " was not run: its approval is " + waited.status + ".");
        got = await raw.${APPROVALS}.redeem({ held, task });
        if (got.held) throw new Error(held.operation + " was not run: its approval is no longer valid. Ask again.");
      }
      if ("done" in got) return got.done;
      if (got.stored) return got.stored;
      if (got.refused) {
        const problems = got.refused.problems.length ? ": " + got.refused.problems.join("; ") : "";
        throw new Error(got.refused.message + problems);
      }
      const why = got.denied ?? got.uncertain ?? got.failed;
      throw new Error(why ? why.message : "The gateway answered something this sandbox does not understand.");
    }`;

/** The model's code wrapped for the given provider bindings. The code is normalized first (Code Mode accepts an arrow
 * function, statements, or one expression), so the wrapper always calls a function.
 *
 *   async () => {
 *     const __shadow = ((raw) => { ...queue, settle, hold...; return { dataforseo: hold("dataforseo"), ... } })(
 *       { approvals, dataforseo, google });
 *     return await (async (approvals, __shadow, dataforseo, google) => await (CODE
 *     )())(undefined, undefined, __shadow.dataforseo, __shadow.google);
 *   }
 *
 * Providers are identifiers from the menu (checked /^[a-z][a-z0-9]*$/ before they get here), never model text. */
export function wrapProgram(code: string, providers: readonly string[]): string {
  const raw = [APPROVALS, ...providers].join(", ");
  const shadows = providers.map((p) => `${p}: hold(${JSON.stringify(p)})`).join(", ");
  const params = [APPROVALS, "__shadow", ...providers].join(", ");
  const args = ["undefined", "undefined", ...providers.map((p) => `__shadow.${p}`)].join(", ");
  return `async () => {
  const __shadow = ((raw) => {
    let queue = Promise.resolve();
    const settle = ${SETTLE};
    const hold = (provider) => new Proxy({}, {
      get: (_, method) => typeof method !== "string" || method === "then" ? undefined : (input) => {
        const task = input ?? {};
        const asked = raw[provider][method](task);
        asked.catch(() => {});
        const settled = queue.then(() => asked).then((got) => settle(got, task));
        queue = settled.catch(() => {});
        return settled;
      },
    });
    return { ${shadows} };
  })({ ${raw} });
  return await (async (${params}) => await (${normalizeCode(code)}
  )())(${args});
}`;
}
