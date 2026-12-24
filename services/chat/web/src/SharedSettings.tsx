import { ArrowLeft01Icon, Notification01Icon } from "@hugeicons/core-free-icons";
import { useEffect, useId, useState } from "react";
import type { BotView } from "../../src/clientwire";
import type { ComputerView } from "../../src/computerwire";
import type { Change, Settings } from "../../src/config";
import { ApiError, botInfo, changeInfo, COULD_NOT_SAVE } from "./api";
import { Computers } from "./Computers";
import { ModelSignIns } from "./ModelSignIns";
import type { useNotifications } from "./notifications";
import { Plan } from "./Plan";
import { Skills } from "./Skills";
import { Button, IconButton } from "./ui/button";
import { Textarea } from "./ui/field";
import { Group, Hint, Pill, Problem } from "./ui/panel";
import { Spinner } from "./ui/spinner";

const SCOPE = "*";

export type SettingsPath = "/settings" | "/billing";

type Props = {
  path: SettingsPath;
  seq: number | undefined;
  offline: boolean;
  bots: BotView[];
  computers: ComputerView[];
  onForget: (id: string) => void;
  notifications: ReturnType<typeof useNotifications>;
  onBack: () => void;
};

export function SettingsPage({ path, seq, offline, bots, computers, onForget, notifications, onBack }: Props) {
  const id = useId();
  const billing = path === "/billing";
  return (
    <section className="h-full overflow-y-auto bg-white font-sans text-14 text-ink antialiased" aria-labelledby={`${id}-title`}>
      <div className="mx-auto w-full max-w-180 px-5 pt-[calc(--spacing(5)+var(--inset-top))] pb-[calc(--spacing(10)+env(safe-area-inset-bottom))] md:px-8 md:pt-11">
        <header className="mb-7 flex items-center gap-2">
          <IconButton icon={ArrowLeft01Icon} label="Back" onClick={onBack} className="-ml-1.5 md:hidden" />
          <h2 id={`${id}-title`} className="m-0 text-24 font-semibold tracking-[-0.025em]">{billing ? "Billing" : "Global settings"}</h2>
        </header>
        {billing ? (
          <Plan offline={offline} bots={bots} />
        ) : (
          <GlobalSettings seq={seq} offline={offline} computers={computers} onForget={onForget} notifications={notifications} />
        )}
      </div>
    </section>
  );
}

function GlobalSettings({ seq, offline, computers, onForget, notifications }: Pick<Props, "seq" | "offline" | "computers" | "onForget" | "notifications">) {
  const [info, setInfo] = useState<Settings | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    botInfo(SCOPE).then(
      (next) => live && setInfo(next),
      (error: Error) => live && setProblem(error.message),
    );
    return () => {
      live = false;
    };
  }, [seq]);

  async function apply(change: Change): Promise<string | null> {
    if (!info || offline || busy) return COULD_NOT_SAVE;
    setBusy(true);
    setProblem(null);
    try {
      setInfo(await changeInfo(SCOPE, info.rev, change));
      return null;
    } catch (error) {
      return error instanceof ApiError ? error.message : COULD_NOT_SAVE;
    } finally {
      setBusy(false);
    }
  }

  /** For a control with no room for bad news: the page shows it. */
  async function applyHere(change: Change): Promise<boolean> {
    const refused = await apply(change);
    setProblem(refused);
    return refused === null;
  }

  const items = info?.items ?? [];
  const instructions = items.find((i) => i.kind === "role")?.body.text ?? "";

  return (
    <>
      {problem && <Problem>{problem}</Problem>}
      {info?.detail && <p className="m-0 mb-4 rounded-field bg-subtle px-3 py-2 text-13 text-ink-2">{info.detail}</p>}
      {!info ? (
        !problem && <div className="grid place-items-center py-10"><Spinner size={20} /></div>
      ) : (
        <>
          <ModelSignIns bot={null} offline={offline} />
          <Computers computers={computers} offline={offline} onForget={onForget} />
          <GlobalInstructions
            value={instructions}
            disabled={offline || busy}
            onSave={(text) => applyHere({ op: "put", item: { kind: "role", key: "", body: { text } } })}
          />
          <Skills info={info} onInfo={setInfo} offline={offline} busy={busy} apply={apply} onToggle={applyHere} />
        </>
      )}
      {notifications && (
        <Group title="Notifications" action={notifications.status === "on" && <Pill tone="connected">On for this device</Pill>}>
          {notifications.problem && <Problem>{notifications.problem}</Problem>}
          {notifications.status === "blocked" ? (
            <Hint>Allow notifications for this site in your browser settings.</Hint>
          ) : (
            <>
              {notifications.status !== "on" && (
                <Button size="sm" icon={Notification01Icon} loading={notifications.status === "registering"} onClick={notifications.turnOn}>
                  {notifications.status === "failed" ? "Try again" : "Turn on notifications"}
                </Button>
              )}
              <Hint>Get a push for every Needs you item and alerts you set, even while Bucky is open. Other replies stay quiet.</Hint>
            </>
          )}
        </Group>
      )}
    </>
  );
}

function GlobalInstructions({ value, disabled, onSave }: { value: string; disabled: boolean; onSave: (text: string) => Promise<boolean> }) {
  const [draft, setDraft] = useState<string | null>(null);
  const hint = useId();

  return (
    <Group title="Global AGENTS.md">
      <Textarea
        aria-label="Global AGENTS.md"
        aria-describedby={hint}
        rows={4}
        className="max-h-[50dvh] field-sizing-content"
        placeholder="Write instructions for every bot…"
        value={draft ?? value}
        disabled={disabled}
        onChange={(e) => setDraft(e.target.value === value ? null : e.target.value)}
      />
      <div className="mt-2 flex flex-wrap items-center justify-end gap-2">
        <p id={hint} className="m-0 mr-auto text-12 text-ink-3">Applies to all current and future bots alongside their individual roles.</p>
        {draft !== null && (
          <>
            <Button size="sm" variant="ghost" disabled={disabled} onClick={() => setDraft(null)}>Cancel</Button>
            <Button size="sm" variant="primary" disabled={disabled} onClick={async () => {
              if (await onSave(draft)) setDraft(null);
            }}>Save</Button>
          </>
        )}
      </div>
    </Group>
  );
}
