import { Globe02Icon, Shield01Icon, Wifi01Icon } from "@hugeicons/core-free-icons";
import { useRef } from "react";
import type { MacApp } from "../../src/macapp";
import { Button } from "./ui/button";
import { Dialog } from "./ui/dialog";
import { Icon, type IconData } from "./ui/icon";

const TERMS: { icon: IconData; text: string }[] = [
  { icon: Globe02Icon, text: "Only for websites that turn your bots’ computers away." },
  { icon: Shield01Icon, text: "Your bots can’t reach this Mac or other devices at home." },
  { icon: Wifi01Icon, text: "Paused on a phone hotspot. Turn it off at any time." },
];

/** Asked once, the first time the app is open with its owner signed in. */
export function LendNetwork({ app, open }: { app: MacApp; open: boolean }) {
  // It comes by itself, maybe while the owner types, and no key they press may answer it.
  const words = useRef<HTMLParagraphElement>(null);
  const answer = (on: boolean) => void app.lend("network", on);
  return (
    <Dialog
      open={open}
      onOpenChange={(open) => !open && answer(false)}
      title="Let your bots use this Mac’s internet?"
      width={456}
      initialFocus={words}
      footer={
        <>
          <Button variant="ghost" onClick={() => answer(false)}>Not now</Button>
          <Button variant="primary" onClick={() => answer(true)}>Turn on</Button>
        </>
      }
    >
      <p ref={words} tabIndex={-1} className="m-0 text-14 text-ink-2 outline-none">Some websites block visitors that come from a data center, where your bots’ computers are. Through your own connection, those websites open.</p>
      <ul className="m-0 grid list-none gap-2.5 p-0 pb-1 text-14">
        {TERMS.map(({ icon, text }) => (
          <li key={text} className="flex gap-2.5">
            <Icon icon={icon} size={17} className="mt-0.75 text-ink-3" />
            <span>{text}</span>
          </li>
        ))}
      </ul>
    </Dialog>
  );
}
