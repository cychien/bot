import { CheckIcon, CheckmarkCircle02Icon, PlusIcon } from "@hugeicons/core-free-icons";
import { lazy, type ReactNode, Suspense, useState } from "react";
import type { HarnessId } from "../../src/wire";
import type { Setup } from "./setup";
import { HARNESSES, HARNESS_NAMES, connectionOf } from "./harnesses";
import { HarnessLogo } from "./ui/logos";
import { Button } from "./ui/button";
import { cx } from "./ui/cx";
import { Icon } from "./ui/icon";
import { BuckyHero } from "./ui/mark";

const ConnectHarness = lazy(() => import("./ConnectHarness").then((m) => ({ default: m.ConnectHarness })));

export function NoBots({ onMake }: { onMake: () => void }) {
  return (
    <div className="flex flex-col items-center gap-4 px-5 py-10 text-center">
      <p className="m-0 text-15 text-ink-2">You don’t have any bots yet.</p>
      <Button variant="primary" onClick={onMake}>Create bot</Button>
    </div>
  );
}

/** A new account's first steps: connect a harness for its bots to think with, then make its first bot. */
export function Welcome({ offline, setup, onMake }: { offline: boolean; setup: Setup; onMake: () => void }) {
  const { logins, problem, reload } = setup;
  const [connecting, setConnecting] = useState<HarnessId | null>(null);

  const connected = logins !== null && HARNESSES.some((h) => connectionOf(logins, h) === "connected");
  return (
    <div className="flex h-full justify-center overflow-y-auto bg-white px-5 py-10 font-sans text-15 text-ink antialiased [color-scheme:light] sm:px-8 sm:py-18">
      <div className="w-full max-w-140">
        <BuckyHero size={104} className="block max-sm:h-auto max-sm:w-20" />
        <h2 className="m-0 mt-6 text-28 font-semibold tracking-[-0.025em]">Welcome to Bucky</h2>
        <p className="m-0 mt-2 text-ink-2">Each bot works on a computer of its own. Two steps to your first one.</p>
        <ol className="m-0 mt-9 list-none rounded-card border border-solid border-line p-0">
          <WelcomeStep n={1} state={connected ? "done" : "now"} title="Connect a harness">
            <p className="m-0 mt-1 text-14 text-ink-2">Bots run on your own Claude or ChatGPT subscription. The gateway keeps the sign-in; no bot’s computer ever holds it.</p>
            <ul className="m-0 mt-2 list-none p-0">
              {HARNESSES.map((harness) => {
                const connection = logins === null ? null : connectionOf(logins, harness);
                return (
                  <li key={harness} className="flex min-h-12 items-center gap-2.5 border-0 border-t border-solid border-line py-2 first:border-t-0">
                    <span className="grid w-5 place-items-center text-ink">
                      <HarnessLogo harness={harness} />
                    </span>
                    <b className="text-14 font-medium">{HARNESS_NAMES[harness]}</b>
                    <span className="flex-1" />
                    {connection === "connected" ? (
                      <span className="inline-flex items-center gap-1.5 text-13 text-ink-2">
                        <Icon icon={CheckmarkCircle02Icon} size={16} className="text-ok" />
                        Connected
                      </span>
                    ) : connection !== null ? (
                      <Button size="sm" disabled={offline} onClick={() => setConnecting(harness)}>
                        {connection === "expired" ? "Reconnect" : "Connect"}
                      </Button>
                    ) : null}
                  </li>
                );
              })}
            </ul>
            {problem && (
              <p role="alert" className="m-0 mt-2 text-13 text-bad">
                {problem}
              </p>
            )}
          </WelcomeStep>
          <WelcomeStep n={2} state={connected ? "now" : "later"} title="Make your first bot">
            <p className="m-0 mt-1 text-14 text-ink-2">Give it a name and say what it does. It is ready in about half a minute.</p>
            <Button variant="primary" lead={<Icon icon={PlusIcon} size={15} />} disabled={!connected || offline} onClick={onMake} className={cx("mt-4", !connected && "disabled:bg-subtle disabled:text-ink-3 disabled:opacity-100")}>
              New bot
            </Button>
          </WelcomeStep>
        </ol>
      </div>
      <Suspense fallback={null}>
        <ConnectHarness
          harness={connecting}
          offline={offline}
          onClose={() => setConnecting(null)}
          onConnected={() => {
            setConnecting(null);
            reload();
          }}
        />
      </Suspense>
    </div>
  );
}

function WelcomeStep({ n, state, title, children }: { n: number; state: "done" | "now" | "later"; title: string; children: ReactNode }) {
  return (
    <li className="flex gap-4 border-0 border-t border-solid border-line px-6 py-5.5 first:border-t-0 max-sm:px-4">
      <span
        className={cx(
          "grid size-6.5 shrink-0 place-items-center rounded-full text-13 font-semibold",
          state === "done" ? "bg-ok text-white" : state === "now" ? "bg-ink text-white" : "bg-subtle text-ink-2",
        )}
      >
        {state === "done" ? <Icon icon={CheckIcon} size={16} strokeWidth={2.5} /> : n}
      </span>
      <div className="min-w-0 flex-1">
        <h3 className={cx("m-0 text-15 font-semibold", state === "later" ? "text-ink-2" : "text-ink")}>{title}</h3>
        {children}
      </div>
    </li>
  );
}
