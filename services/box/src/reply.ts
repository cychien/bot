// What a turn told its owner, on any harness. A harness closes a turn with its last message alone, while its own
// terminal leaves every message on screen: an answer given before more work, and one a Stop cut short, are the reply too.
import { isAnswer } from "../../chat/src/wire.ts";
import type { HarnessEvent } from "./harness/harness.ts";

export class TurnReply {
  private readonly answers: string[] = [];
  /** The last message it wrote, finished or not, until it works again. */
  private latest = "";

  hear(event: HarnessEvent): void {
    if (event.t === "delta") this.latest = event.text;
    if (event.t !== "progress") return;
    for (const step of event.steps) {
      if (step.kind === "tool") this.latest = "";
      if (step.kind !== "text") continue;
      this.latest = step.text;
      if (isAnswer(step.text)) this.answers.push(step.text.trim());
    }
  }

  /** `closing` is the harness's own reply; `cut` says the turn ended before the agent was done. */
  whole(closing: string, cut: boolean): string {
    const last = cut && !closing.trim() ? this.latest : closing;
    const earlier = this.answers.filter((answer) => !last.includes(answer));
    return earlier.length ? [...earlier, last.trim()].filter(Boolean).join("\n\n") : last;
  }
}
