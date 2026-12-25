# Build a feature

Before coding, turn the user's goal into a concrete journey with starting data, an action and an observable result. Pick a case that should be rejected or remain unchanged. Trace a similar feature from its entry point to the source of truth. Use [architecture](../architect/SKILL.md) to settle uncertain ownership, compatibility or performance decisions.

Open the change's own worktree with `chat.open_worktree`. Build the smallest useful path end to end. Validate external inputs at the boundary and enforce permissions where the action happens. Follow local error conventions. Could a slow response, empty result or retry leave someone stuck?

Share a rule when its callers should change together. Similar code can stay separate when the rules evolve independently. Use names to show intent and comments for constraints the code can't explain.

Exercise the path early. Add a focused test for the rule most likely to break and check that it can catch a wrong result. For example, when adding a retry button, simulate a timeout after the server accepted the first request and check that the second attempt creates only one record.

Apply the [verification workflow](../verify/SKILL.md) to the finished change. Walk the original journey in the actual app, check the negative case and an existing flow that shares the changed code. Follow side effects through to their final state. Fix mismatches within scope, preserve failing cases and repeat the affected checks after the last edit.

Show what the user can now do, what you observed and any remaining uncertainty. Share a [preview](../preview/SKILL.md) or publish a PR only when authorized.
