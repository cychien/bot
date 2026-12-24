import { useEffect, useState } from "react";
import { pushKey, registerPush } from "./api";

type Status = "unsupported" | "blocked" | "off" | "registering" | "on" | "failed";

function initialStatus(): Status {
  if (!("serviceWorker" in navigator && "PushManager" in window && "Notification" in window) || needsInstallation()) return "unsupported";
  if (Notification.permission === "denied") return "blocked";
  return Notification.permission === "granted" ? "registering" : "off";
}

export function useNotifications() {
  const [status, setStatus] = useState(initialStatus);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    if (status !== "registering") return;
    let current = true;
    subscribe().then(
      (ready) => {
        if (!current) return;
        if (!ready) setProblem("Push notifications are not configured on this server.");
        setStatus(ready ? "on" : "failed");
      },
      () => {
        if (!current) return;
        setProblem("Could not register this device for notifications.");
        setStatus("failed");
      },
    );
    return () => { current = false; };
  }, [status]);

  async function turnOn() {
    setProblem(null);
    try {
      const answer = Notification.permission === "granted" ? "granted" : await Notification.requestPermission();
      setStatus(answer === "granted" ? "registering" : answer === "denied" ? "blocked" : "off");
    } catch {
      setProblem("Could not request notification permission.");
    }
  }

  if (status === "unsupported") return null;
  return { status, turnOn, problem };
}

async function subscribe(): Promise<boolean> {
  const { key } = await pushKey();
  if (!key) return false;
  const registration = await navigator.serviceWorker.ready;
  const subscription = (await registration.pushManager.getSubscription()) ?? (await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key }));
  await registerPush(subscription.toJSON());
  return true;
}

export function needsInstallation(): boolean {
  return /iPhone|iPad/.test(navigator.userAgent) && !standalone();
}

function standalone(): boolean {
  return window.matchMedia("(display-mode: standalone)").matches || (navigator as { standalone?: boolean }).standalone === true;
}
