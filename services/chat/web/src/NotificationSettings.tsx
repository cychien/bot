import { Notification01Icon } from "@hugeicons/core-free-icons";
import { useEffect, useState } from "react";
import type { NotificationKind, NotificationSettings } from "../../src/clientwire";
import { changeNotifications, COULD_NOT_SAVE, notificationSettings } from "./api";
import type { useNotifications } from "./notifications";
import { Button } from "./ui/button";
import { Group, Hint, List, Pill, Problem, Row, Toggle } from "./ui/panel";

const KINDS: { kind: NotificationKind; title: string; detail: string }[] = [
  { kind: "needs", title: "Needs you", detail: "Questions, approvals and failures" },
  { kind: "finished", title: "Finished work", detail: "What you asked for, unless you saw it end" },
];

const PHONE = /iPhone|iPad|Android/;

export function Notifications({ device, offline }: { device: ReturnType<typeof useNotifications>; offline: boolean }) {
  const { status, turnOn } = device;
  const [settings, setSettings] = useState<NotificationSettings | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    if (offline || status === "registering") return;
    let current = true;
    notificationSettings().then(
      (next) => current && setSettings(next),
      (error: Error) => current && setProblem(error.message),
    );
    return () => { current = false; };
  }, [offline, status]);

  async function change(kind: NotificationKind, on: boolean) {
    const before = settings!;
    setProblem(null);
    setSettings({ ...before, [kind]: on });
    try {
      setSettings(await changeNotifications({ [kind]: on }));
    } catch {
      setSettings(before);
      setProblem(COULD_NOT_SAVE);
    }
  }

  const names = [...new Set(settings?.devices.map(({ name }) => name))];
  return (
    <Group title="Notifications" action={status === "on" && <Pill tone="connected">On for this device</Pill>}>
      {(problem ?? device.problem) && <Problem>{problem ?? device.problem}</Problem>}
      <List>
        {KINDS.map(({ kind, title, detail }) => (
          <Row key={kind} title={title} detail={detail}
            actions={<Toggle on={settings?.[kind] ?? true} label={title} disabled={!settings || offline} onChange={(on) => void change(kind, on)} />} />
        ))}
      </List>
      {(status === "off" || status === "registering" || status === "failed") && (
        <div className="mt-3">
          <Button size="sm" icon={Notification01Icon} loading={status === "registering"} onClick={turnOn}>
            {status === "failed" ? "Try again" : "Turn on for this device"}
          </Button>
        </div>
      )}
      {status === "blocked" && <Hint>This device blocks them. Allow notifications for this site in your browser settings.</Hint>}
      {status === "install" && <Hint>To get them on this device, tap Share, then Add to Home Screen, and open Bucky from there.</Hint>}
      {names.length > 0 && <Hint>Sent to {new Intl.ListFormat("en").format(names)}.</Hint>}
      {settings && status !== "install" && !names.some((name) => PHONE.test(name)) && (
        <Hint>To get them on your phone, turn them on in Bucky there. On an iPhone, add it to the Home Screen first.</Hint>
      )}
    </Group>
  );
}
