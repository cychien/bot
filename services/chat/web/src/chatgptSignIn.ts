import type { ModelLoginView } from "../../../gateway/src/modelauth";
import { ApiError, addModelSignIn } from "./api";

/** The ChatGPT device-code sign-in the gateway runs: `onCode` hears the code to confirm on OpenAI's site, and the
 * promise settles once ChatGPT confirms it, or quietly when `cancelled` turns true. */
export async function signInWithChatgpt(onCode: (code: { code: string; url: string }) => void, cancelled: () => boolean): Promise<ModelLoginView | undefined> {
  const started = await addModelSignIn("openai", { start: true });
  if (!("pending" in started)) throw new ApiError("The sign-in did not start. Try again.", 502);
  const { code, url, poll, interval } = started.pending;
  if (cancelled()) return;
  onCode({ code, url });
  while (!cancelled()) {
    await new Promise((r) => setTimeout(r, Math.max(interval, 2) * 1000));
    if (cancelled()) return;
    const answer = await addModelSignIn("openai", { finish: poll });
    if (cancelled()) return;
    if ("id" in answer) return answer;
    if (!("waiting" in answer)) throw new ApiError("The sign-in did not finish. Try again.", 502);
  }
}
