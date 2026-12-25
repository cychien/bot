import { Download01Icon } from "@hugeicons/core-free-icons";
import type { ReactNode } from "react";
import { ButtonAnchor } from "./ui/button";
import { BuckyMark, Lockup } from "./ui/mark";

const DMG = "https://github.com/cychien/bot/releases/latest/download/Bucky.dmg";

/** Where an invite's email sends people for the Mac app. Apple has not checked the app, so macOS opens it only once its
 * owner allows it in System Settings. */
export function GetMac() {
  return (
    <div className="flex min-h-full flex-col bg-white font-sans text-15 text-ink antialiased [color-scheme:light]">
      <header className="flex items-center px-5 pt-[max(--spacing(5),var(--inset-top))] pb-5 sm:px-8 sm:pt-6 sm:pb-6">
        <a href="/" aria-label="Bucky on the web"><Lockup /></a>
      </header>
      <main className="grid flex-1 place-items-center px-6 pb-18">
        <div className="flex w-full max-w-100 flex-col items-center">
          <BuckyMark size={64} className="max-sm:size-14 max-sm:h-auto" />
          <h1 className="m-0 mt-6 text-center text-28 font-semibold tracking-[-0.025em]">Bucky for Mac</h1>
          <p className="m-0 mt-2 text-center text-ink-2">For Macs with macOS 13 or later.</p>
          <ButtonAnchor href={DMG} variant="primary" size="lg" icon={Download01Icon} className="mt-8 w-full">Download for Mac</ButtonAnchor>
          <h2 className="m-0 mt-10 self-start text-15 font-semibold">Open it the first time</h2>
          <ol className="m-0 mt-3 grid w-full list-none gap-3 p-0">
            <Step n={1}>Open the download and drag Bucky to Applications.</Step>
            <Step n={2}>Open Bucky. macOS says that Apple could not verify it. Choose <b className="font-medium text-ink">Done</b>.</Step>
            <Step n={3}>Open System Settings, then Privacy &amp; Security. Scroll down and choose <b className="font-medium text-ink">Open Anyway</b> next to Bucky.</Step>
            <Step n={4}>Sign in with the Google account you were invited with.</Step>
          </ol>
        </div>
      </main>
    </div>
  );
}

function Step({ n, children }: { n: number; children: ReactNode }) {
  return (
    <li className="flex gap-3 text-ink-2">
      <span aria-hidden className="grid size-6 shrink-0 place-items-center rounded-full bg-subtle text-13 font-medium text-ink">{n}</span>
      <span>{children}</span>
    </li>
  );
}
