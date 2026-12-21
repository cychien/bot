# Design a change

Trace one real request. What must stay true as it moves through the system? Give each fact one owner and derive related values where practical. If completion always has a timestamp, `completedAt` alone can express both whether and when it happened.

For retryable writes, consider a successful write whose response was lost. How can a retry recover the result without repeating the effect? If writers race, check whether they can own separate data before adding coordination.

Compare viable designs on the same example. Identify the assumption most likely to reverse the decision and what result would change your mind.

**Test the decision while planning.** When a fact can be checked, check it before recommending a design. Use existing traces or build the smallest disposable prototype outside the product diff. To check retry behavior, interrupt a request against a test dependency and inspect the second attempt. For a layout choice, render the variants with the same content and try the interaction. Stop once the experiment distinguishes the options.

When numbers drive the choice, measure the baseline and alternatives under comparable conditions. Use representative inputs, repeat noisy runs and report the workload, units, spread and how to reproduce the measurement. Separate cold starts from steady state where relevant. Label estimates and explain what the experiment cannot establish. If the real environment is unavailable, give a conditional recommendation and name the measurement that would settle it.

Recommend one design with the evidence and tradeoff. Show the interface and [affected callers](../blast-radius/SKILL.md). For migrations, consider mixed versions and how to detect and recover from a bad rollout. Identify the first independently testable change. Leave the prototype out of the implementation.
