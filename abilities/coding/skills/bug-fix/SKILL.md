# Fix a bug

Open the fix's own worktree with `chat.open_worktree` and reproduce the symptom there from the user's entry point. Match the relevant account state, data, timing and environment. Capture expected and actual behavior. If you need a fixture, state what it leaves untested.

Find the first point where state diverges. Choose an observation that distinguishes plausible causes. For intermittent failures, capture event order and control timing to reproduce it. If successive fixes fail, test the assumption they share and remove your speculative changes.

Choose the narrowest regression test that reproduces the failure. Where practical, watch it fail for the original reason. Fix the cause, check [other callers](../blast-radius/SKILL.md) for the same assumption and repeat the user's flow alongside a case that already worked.
