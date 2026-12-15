// What land does to pull requests that land together with no agent and no checkout: keep a stack linear, keep the
// owner asked, and keep the one merge request on the frontier.
//
// This is the one home of the rule: `land.py next` never arms, merges, or rebases a stack on GitHub. Its cases are
// `test/fixtures/drive_cases.json`; change the rule by changing a case first.
//
// The relay decides nothing else about a pull request. Whether an approval counts is `land/policy`'s, read here as that
// check's result; what needs an agent is `land.py next`'s, and the relay only tells the inbox what happened.

/** Why a layer cannot merge until someone acts or a verdict reports; the first that holds, in this order. "stale": its
 * base was force-pushed, which changed its diff under the same head, and no land/policy run started after that push.
 * "regate": held by a verdict whose run started before the base's land-policy.yml last changed; a rerun replays the
 * workflow it ran, so only a new head is judged by the new gate. */
export type Block = "closed" | "parked" | "conflict" | "red" | "answer" | "stale" | "regate" | "held";

/** One open pull request, reduced to what the rule reads. */
export interface Layer {
  number: number;
  head: string;
  block: Block | null;
  /** A required check, land/policy included, has not reported on `head`. */
  pending: boolean;
  /** Its direct base (the layer below, or the landing's base) has commits its head lacks. */
  behind: boolean;
  /** This pull request owns an auto-merge request. In a stack one layer does, and it covers every layer below. */
  armed: boolean;
  /** Reviewers with a pending review request, or an approval given on `head`. */
  asked: readonly string[];
}

/** The open pull requests that land together: a stack's layers, bottom to top, or one unstacked pull request. */
export interface Landing {
  stacked: boolean;
  layers: readonly Layer[];
  /** `reviewers` of the default branch's `.github/land.json`, else the repository's owner. */
  reviewers: readonly string[];
}

export interface LayerHead {
  number: number;
  /** The head the read showed: every write names it, so a layer that moved since is refused, not rewritten. */
  head: string;
}

export type Action =
  | { action: "update-branch"; number: number; head: string }
  | { action: "rebase-stack"; layers: LayerHead[] }
  | { action: "request-review"; number: number; reviewers: string[] }
  | { action: "arm-frontier"; layer: LayerHead; disarm: number | null }
  | { action: "merge-frontier"; layer: LayerHead; disarm: number | null }
  | { action: "disarm"; number: number };

const STOPS_A_REBASE: readonly Block[] = ["closed", "parked", "conflict"];

const at = (layer: Layer): LayerHead => ({ number: layer.number, head: layer.head });

/** The index of the highest layer such that it and every layer below it have no block; null when the bottom layer has
 * one. Pending checks do not lower it: GitHub waits for them under the request. */
export function frontier(layers: readonly Layer[]): number | null {
  let top: number | null = null;
  for (let i = 0; i < layers.length && layers[i].block === null; i++) top = i;
  return top;
}

function asks(landing: Landing): Action[] {
  return landing.layers.flatMap((layer) => {
    if (layer.block !== "held" || layer.pending) return [];
    const missing = landing.reviewers.filter((r) => !layer.asked.includes(r));
    return missing.length ? [{ action: "request-review" as const, number: layer.number, reviewers: [...missing] }] : [];
  });
}

/** The agentless actions this landing needs now, in order. [] is the steady state, and applying the result and reading
 * again reaches it.
 *
 * Unstacked (one layer):
 *   behind, no block or regate, armed -> [update-branch]              a held pull request is left for its approval
 *   armed, no block, none pending     -> [merge-frontier]             GitHub's auto-merge does not always fire on
 *                                                                     the last check, and nobody else may be watching
 *   else                              -> asks
 * Stacked:
 *   top   = frontier(layers)
 *   first = the lowest behind layer, not counting the bottom layer while top is null
 *   stop  = the lowest layer at or above `first` whose block is in STOPS_A_REBASE, else past the top layer
 *   first exists and stop > first     -> [rebase-stack layers[first..stop)]   alone: every head it names will change
 *   asks  = request-review (reviewers not in layer.asked) for each layer with block "held" and not pending
 *   owner = the highest armed layer, or null
 *   top is null                       -> asks, + [disarm owner] when there is one: nothing under it can merge
 *   owner == top, none up to top pending -> asks + [merge-frontier top], as for an unstacked pull request
 *   owner == top                      -> asks
 *   every layer up to top not pending -> asks + [merge-frontier top, disarm: owner]
 *   else                              -> asks + [arm-frontier top, disarm: owner when owner > top]
 */
export function drive(landing: Landing): Action[] {
  const { layers } = landing;
  if (!landing.stacked) {
    const only = layers[0];
    if (only && only.behind && (only.block === null || only.block === "regate") && only.armed) {
      return [{ action: "update-branch", number: only.number, head: only.head }];
    }
    if (only && only.armed && only.block === null && !only.pending) return [{ action: "merge-frontier", layer: at(only), disarm: null }];
    return asks(landing);
  }
  const top = frontier(layers);
  const from = top === null ? 1 : 0;
  const first = layers.findIndex((layer, i) => i >= from && layer.behind);
  if (first >= 0) {
    const blocked = layers.findIndex((layer, i) => i >= first && layer.block !== null && STOPS_A_REBASE.includes(layer.block));
    const stop = blocked >= 0 ? blocked : layers.length;
    if (stop > first) return [{ action: "rebase-stack", layers: layers.slice(first, stop).map(at) }];
  }
  const asked = asks(landing);
  let owner: number | null = null;
  layers.forEach((layer, i) => {
    if (layer.armed) owner = i;
  });
  if (top === null) return owner === null ? asked : [...asked, { action: "disarm", number: layers[owner].number }];
  const ready = layers.slice(0, top + 1).every((layer) => !layer.pending);
  if (owner === top) return ready ? [...asked, { action: "merge-frontier", layer: at(layers[top]), disarm: null }] : asked;
  const disarm = owner === null ? null : layers[owner].number;
  if (ready) {
    return [...asked, { action: "merge-frontier", layer: at(layers[top]), disarm }];
  }
  return [...asked, { action: "arm-frontier", layer: at(layers[top]), disarm: owner !== null && owner > top ? disarm : null }];
}
