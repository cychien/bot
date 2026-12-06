// The program the sandbox actually runs: the model's function, inside a wrapper that turns a gateway hold into Code
// Mode's durable pause. Pure string building, deterministic for a given (code, providers), so every replay pass of an
// execution runs the identical program and issues the identical sequence of connector calls.
//
// For each provider global (`dataforseo`, `google`), the wrapper shadows it with an object whose every method does:
//
//   got = await raw.method(task)                  connector call n: the gateway decides once (free, grant, ticket, hold)
//   if got.held:
//     await approvals.wait(got.held)              call n+1, requiresApproval: the execution pauses here, durably
//     got = await approvals.redeem({ held: got.held, task })
//                                                 call n+2, after approval: runs against exactly that ticket
//   return got.done ?? got.stored
//
// On the replay after approval, call n returns its recorded hold (the gateway is not asked again, no second ticket),
// call n+1 runs its body (which checks the gateway's decision), and call n+2 runs for real, bound to the ticket the
// owner approved. A grant-covered or free call
// never pauses at all: one connector call, one gateway decision.
//
// The wrapper is ergonomics, not authority. Code that reaches past it (`globalThis.dataforseo`) gets the raw hold and
// no data: the gateway still refuses to run an unapproved call.

export const APPROVALS = "approvals";
export const RESULTS = "results";

/** The model's code (an async arrow function, as Code Mode expects) wrapped for the given provider globals. */
export function wrapProgram(code: string, providers: readonly string[]): string {
  // `async () => {
  //    const __hold = (raw) => new Proxy({}, { get: (_, method) => async (task) => { ...as above... } });
  //    ${providers.map(p => `const ${p} = __hold(globalThis.${p});`).join("\n")}
  //    return await (${code})();
  //  }`
  // providers are identifiers from the menu (checked /^[a-z][a-z0-9]*$/ before they get here), never model text.
  throw new Error("not implemented");
}
