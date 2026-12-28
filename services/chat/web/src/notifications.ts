import { useEffect, useState } from "react";
import { pushKey, registerPush } from "./api";
import { macApp } from "./macApp";
import { isHomeScreenApp } from "./ui/media";

type Status = "unsupported" | "install" | "blocked" | "off" | "registering" | "on" | "failed";

function initialStatus(): Status {
  if (macApp) return "on";
  if (needsInstallation()) return "install";
  if (!("serviceWorker" in navigator && "PushManager" in window && "Notification" in window)) return "unsupported";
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

  return { status, turnOn, problem };
}

/** Takes back this device's notifications of what the owner has seen since, here or on another device. */
export async function closeSeen(seen: Readonly<Record<string, number>>): Promise<void> {
  try {
    const registration = await navigator.serviceWorker?.getRegistration();
    for (const notification of (await registration?.getNotifications()) ?? []) {
      const [, tab, message] = /\/tabs\/([^/?]+)\?message=(\d+)$/.exec(String(notification.data?.url)) ?? [];
      if (tab && Number(message) <= (seen[decodeURIComponent(tab)] ?? 0)) notification.close();
    }
  } catch {
    // they stay until the owner clears them
  }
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
  return window.matchMedia("(display-mode: standalone)").matches || isHomeScreenApp();
}
