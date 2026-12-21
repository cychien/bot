# Verify the result

What could still be broken if every existing test passed? Spend the most effort on failures that could cost the user data, access, money or trust. A local change may need just one decisive check.

1. **Define success from the request.** For each important promise, identify the starting state, action and observable outcome. Include what must stay unchanged. Derive expected values independently from the spec, a known example or a separate calculation. Reusing the implementation to predict its own output can hide the same mistake twice.

2. **Check the test itself.** For a fix, reproduce the symptom on the old version and run the same case on the change when feasible. Use an isolated checkout or fixture. For new behavior, try a negative control such as a different account or invalid input. If the check also passes on a known wrong result, improve it before trusting it.

3. **Follow the outcome to the end.** Exercise the user's entry point on the revision under test with realistic, disposable data. A queued job should finish and deliver the right output once. Reload a saved preference in a fresh session. For UI, interact at relevant screen sizes, inspect the rendered result and check keyboard, navigation and errors where they matter. For speedups, compare equivalent workloads and check for skipped work, errors and cache effects.

4. **Try to break the result.** Trace [affected callers](../blast-radius/SKILL.md) and pick the most plausible regression. Exercise a neighboring flow that should still work. For risky writes, interrupt or repeat the action and inspect durable state for partial or duplicate effects. For permissions, try both allowed and denied identities. Run relevant repo checks and inspect the final diff for untested branches.

5. **Resolve contradictions.** Investigate intermittent failures and preserve the failing input. After an authorized fix, rerun the failed case and affected checks on the final version. For a verification-only request, report the reproduction and leave product code unchanged.

Report each important claim with a concrete observation or reproducible check. Mark a demonstrated mismatch **failed**, an observed match **passed**, and missing or ambiguous evidence **inconclusive**. Identify simulated dependencies and remaining risk. Distinguish local results, a live preview, pending CI and a confirmed merge.
