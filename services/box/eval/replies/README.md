# Reply quality experiments

This is an opt-in experiment. It runs outside the box and sends only the synthetic cases in this directory to locally signed-in CLIs. It never reads a bot, a production conversation or a live memory. Normal turns and CI do not call a model for evaluation.

## Decision rule

Compare three conditions on the same inputs. Native has no Bucky instructions. Current uses the identity, reply rules and memory rules from this checkout. The candidate changes one instruction in Current. All three see the same facts, explicit preferences and conversation excerpts. Use a clean working directory per call and rotate the order of the conditions. Keep the model and effort fixed within each comparison.

Screen six changes separately on two CLI families. Each change has six examples and two guard cases. Run two passes with different question orders. A batch contains eight unrelated requests, so its eight answers are correlated. Count gains by model and pass. Do not interpret the number of strings as independent trials.

- Each case has mandatory checks and a target. A missing mandatory check also fails the target. A failed control, tool call, missing answer, or new mandatory miss relative to either baseline blocks adoption. No averaging away a regression.
- Require improvement over Current on at least two distinct targets in **each** model and pass, no target loss against Current and at least as many targets met as Native per model and pass. A tie leaves the product alone.
- Before adoption, review blinded pairs for meaning, unsupported claims and verbosity. Confirm finalists on new single requests without the batch wrapper, on both models, and repeat with the surviving instructions combined. Any unresolved regression, cost or functionality concern blocks the change. No extra call, classifier, memory write or output rewrite on a product turn.
- Check delivery separately with recorded event shapes, including stop, exact output, files and user interruptions. A prompt that sounds good in a static transcript cannot prove timing, delivery order, memory persistence or tool behavior. A lossless delivery fix must remove the observed defect on both incoming protocols and preserve all control cases. Test the resulting set against the original events and the product suites.

The checks are conservative screens, not estimates of general intelligence. Read failures in context. Do not edit a rubric after seeing an answer and report it as a previous run. Record a new run if a definition changes.

## Run it

Use Node 24 and run these commands from `services/box`. The unit tests are local. They check the comparisons, scoring controls, and rejection of incomplete runs.

```sh
node --test test/reply-eval.test.ts
```

The following two commands use subscription quota, up to 36 CLI calls per provider. Use an empty private directory for each experiment. The runner checks the login, works in a separate temporary directory per batch and saves only answer strings, configuration, timing and usage. It refuses API key overrides. Leave the two models and efforts fixed for the whole run.

```sh
out=$(mktemp -d)
node eval/replies/run.ts "$out" claude claude-sonnet-5-6 low --run
node eval/replies/run.ts "$out" codex gpt-6.3-astra high --run
node eval/replies/report.ts "$out" blind
```

Before looking at `key.json`, read `blind.json`. Each request has three replies in random order. For each one, record which claims are supported, which constraints it missed, whether it helped the decision, and any unnecessary content. Save this review before matching it to the answer key. Do not use the synthetic tasks as examples in the product prompt.

```sh
node eval/replies/report.ts "$out" score > "$out/scores.json"
```

The report separates mandatory checks, target hits, wins, losses and failed controls by model and pass. A match only checks for a specific observable feature. For example, an answer may give the correct end time without repeating the start time. Review the meaning of discrepancies before acting on them. Eligibility only opens a manual review.

Keep the code revision with the results. Run the same command to resume missing batches. Changing the prompt, inputs, model or effort invalidates previous files. A revised scoring rule has a new rubric digest. Label any rescore separately and retain the original results.

## Coverage limits

The CLI control uses each installed client without appended Bucky instructions. Each provider still supplies its own defaults. These requests share no sessions and use synthetic, fixed facts. A supplied history or preference tests interpretation, not retrieval. Repeat real deliveries against the chat and box suites and `npm run test:native` for the installed clients' tool and session behavior. That smoke test uses local stand-ins for model traffic.
