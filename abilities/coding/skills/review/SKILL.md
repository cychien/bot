# Review a change

Read the diff against the intended base. Trace the promised behavior through callers and tests. Consider permissions, failure, retry and [compatibility](../blast-radius/SKILL.md) where relevant.

Try to demonstrate the failure through a real caller. Could the missing value actually get past the parser?

Lead with findings in order of impact. Give the location, trigger, observable consequence and smallest useful correction. Separate hypotheses from findings. If nothing looks wrong, say what you verified and where risk remains.

For a review queue, check the latest head, review requests, checks and auto-merge state. Link each PR and name the decision needed. Leave approval to the reviewer on GitHub.
