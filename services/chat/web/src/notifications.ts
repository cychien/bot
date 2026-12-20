import { useEffect, useState } from "react";

/** Offers to turn notifications on: browsers, and iOS above all, ask only from a tap. Once allowed, the subscription
 * is sent again at each start, so a renewed one reaches the Desk. */
export function useNotifications(): { offer: boolean; turnOn: () => void; problem: string | null } {
  const supported = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
  const [permission, setPermission] = useState(() => (supported ? Notification.permission : "denied"));
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    if (permission === "granted") subscribe().catch(() => {});
  }, [permission]);

  async function turnOn() {
    try {
      const answer = await Notification.requestPermission();
      setPermission(answer);
      setProblem(answer === "granted" ? null : "Notifications are off for this app.");
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error));
    }
  }

  return { offer: supported && !needsInstallation() && permission === "default", turnOn: () => void turnOn(), problem };
}

async function subscribe(): Promise<void> {
  const { key } = (await (await fetch("/v1/client/push", { credentials: "same-origin" })).json()) as { key: string | null };
  if (!key) return;
  const registration = await navigator.serviceWorker.ready;
  const subscription = (await registration.pushManager.getSubscription()) ?? (await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key }));
  await fetch("/v1/client/push", {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ subscription: subscription.toJSON() }),
  });
}

export function needsInstallation(): boolean {
  return /iPhone|iPad/.test(navigator.userAgent) && !standalone();
}

function standalone(): boolean {
  return window.matchMedia("(display-mode: standalone)").matches || (navigator as { standalone?: boolean }).standalone === true;
}
