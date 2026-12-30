import { useState } from "react";
import { appCode, explain } from "./api";
import { Button } from "./ui/button";
import { BuckyMark } from "./ui/mark";
import { Problem } from "./ui/panel";

/** Where an app sends its owner to sign in: their own browser, which hands the app a session of its own. The press is
 * their word that the app may have one. */
export function OpenApp({ challenge }: { challenge: string }) {
  const [opened, setOpened] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");

  async function open() {
    setBusy(true);
    setProblem("");
    try {
      const { code } = await appCode(challenge);
      location.href = `bucky://signed-in?${new URLSearchParams({ code })}`;
      setOpened(true);
    } catch (error) {
      setProblem(explain(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="grid min-h-full place-items-center bg-white px-6 pb-18 font-sans text-15 text-ink antialiased [color-scheme:light]">
      <div className="flex w-full max-w-85 flex-col items-center text-center">
        <BuckyMark size={64} className="max-sm:size-14 max-sm:h-auto" />
        <h1 className="m-0 mt-6 text-28 font-semibold tracking-[-0.025em]">{opened ? "You’re signed in" : "Open the Bucky app"}</h1>
        <p className="m-0 mt-2 text-balance text-ink-2">{opened ? "Go on in the Bucky app. You can close this tab." : "This signs you in to the app on this device."}</p>
        {problem && <div className="mt-4 w-full text-left"><Problem>{problem}</Problem></div>}
        <Button variant={opened ? "ghost" : "primary"} size="lg" loading={busy} className="mt-8 w-full" onClick={() => void open()}>
          {opened ? "Open it again" : "Open Bucky"}
        </Button>
      </div>
    </main>
  );
}
