import { useEffect, useState } from "react";
import { changeNotifications } from "./api";
import type { useNotifications } from "./notifications";
import { Banner } from "./ui/banner";
import { Button } from "./ui/button";

const OFFER = "notify-offer";
/** Work that takes this long is worth walking away from, so the offer is worth its place. */
const LONG_WORK_MS = 60_000;

/** Offers to tell of the running work's end on a device that would not, once it takes long enough to walk away from.
 * `asked`: when the owner last asked for something. */
export function NotifyOffer({ device, asked }: { device: ReturnType<typeof useNotifications>; asked: number }) {
  const { status, problem, turnOn } = device;
  const long = useLongSince(asked);
  const [accepted, setAccepted] = useState(false);
  const [hidden, setHidden] = useState(() => localStorage.getItem(OFFER) === "hidden");
  if (!long || hidden || (!accepted && status !== "off" && status !== "install")) return null;

  function hide() {
    localStorage.setItem(OFFER, "hidden");
    setHidden(true);
  }

  function accept() {
    setAccepted(true);
    void turnOn();
    void changeNotifications({ finished: true }).catch(() => undefined);
  }

  if (status === "on") return <Banner>You’ll be notified when it’s done, so you can leave.</Banner>;
  if (status === "install" || status === "blocked") {
    return (
      <Banner action={<Button size="sm" variant="ghost" onClick={hide}>OK</Button>}>
        {status === "install"
          ? "To be notified when it’s done, add Bucky to your Home Screen: tap Share, then Add to Home Screen."
          : "This device blocks notifications. Allow them for this site in your browser settings."}
      </Banner>
    );
  }
  return (
    <Banner
      action={
        <span className="flex shrink-0 items-center gap-1">
          <Button size="sm" variant="ghost" onClick={hide}>Not now</Button>
          <Button size="sm" loading={status === "registering"} onClick={accept}>{status === "failed" ? "Try again" : "Notify me"}</Button>
        </span>
      }
    >
      {problem ?? "Get a notification when it’s done?"}
    </Banner>
  );
}

function useLongSince(at: number): boolean {
  const [long, setLong] = useState(false);
  useEffect(() => {
    const left = at + LONG_WORK_MS - Date.now();
    setLong(left <= 0);
    if (left <= 0) return;
    const timer = setTimeout(() => setLong(true), left);
    return () => clearTimeout(timer);
  }, [at]);
  return long;
}
