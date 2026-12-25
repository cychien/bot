import { useCallback, useEffect, useState } from "react";
import type { ModelLoginView } from "../../../gateway/src/modelauth";
import { explain, modelSettings } from "./api";
import { HARNESSES, connectionOf } from "./harnesses";

const REMEMBERED = "setup-done";

/** The account's harness sign-ins, and whether its first step is done: some harness was ever connected. A bot needs one
 * to think with, so until then the app is its Welcome page. `done` is null until known; once known it is remembered on
 * this device, so a reload does not flash the Welcome page. */
export interface Setup {
  logins: ModelLoginView[] | null;
  problem: string | null;
  done: boolean | null;
  reload: () => void;
}

/** The next account to sign in on this device starts with its own first step. */
export function forgetSetup(): void {
  localStorage.removeItem(REMEMBERED);
}

export function useSetup(): Setup {
  const [logins, setLogins] = useState<ModelLoginView[] | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  const reload = useCallback(() => {
    modelSettings().then(
      (settings) => {
        setLogins(settings.logins);
        setProblem(null);
      },
      (error: unknown) => setProblem(explain(error)),
    );
  }, []);

  useEffect(reload, [reload]);

  const known = logins === null ? null : HARNESSES.some((h) => connectionOf(logins, h) !== "none");
  useEffect(() => {
    if (known !== null) localStorage.setItem(REMEMBERED, known ? "1" : "0");
  }, [known]);

  return { logins, problem, reload, done: known ?? (localStorage.getItem(REMEMBERED) === "1" ? true : null) };
}
