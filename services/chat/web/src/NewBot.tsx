import { ComputerIcon } from "@hugeicons/core-free-icons";
import { useEffect, useId, useState } from "react";
import type { ModelLoginView } from "../../../gateway/src/modelauth";
import { type MachineOption, SPRITES } from "../../../gateway/src/machine";
import { BOT_JOB_LIMIT, BOT_NAME_LIMIT } from "../../src/clientwire";
import type { HarnessId } from "../../src/wire";
import { machineOptions, modelSettings } from "./api";
import { HARNESSES, HARNESS_NAMES, connectionOf } from "./harnesses";
import { FlyLogo, HarnessLogo } from "./ui/logos";
import { AvatarPicker } from "./ui/avatar";
import { Button } from "./ui/button";
import { Dialog } from "./ui/dialog";
import { Field, Input, Textarea } from "./ui/field";
import { Icon } from "./ui/icon";
import { Select } from "./ui/select";

export type Make = (bot: { name: string; job: string; provider: string | null; harness: HarnessId; avatar: string | null }) => Promise<string | null>;

interface Props {
  open: boolean;
  offline: boolean;
  onClose: () => void;
  onMake: Make;
}

/** The dialog that makes a bot. Each opening starts empty; a closing one keeps what it showed while it animates out. */
export function NewBot({ open, ...props }: Props) {
  const [opening, setOpening] = useState(0);
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setOpening(opening + 1);
  }
  return <NewBotForm key={opening} open={open} {...props} />;
}

/** What the form knows of the computers: still asking, the answer, or no answer (the Desk then decides on Create). */
type Computers = { kind: "loading" } | { kind: "known"; options: MachineOption[] } | { kind: "unknown" };

function NewBotForm({ open, offline, onClose, onMake }: Props) {
  const id = useId();
  const [name, setName] = useState("");
  const [job, setJob] = useState("");
  const [avatar, setAvatar] = useState<string | null>(null);
  const [harness, setHarness] = useState<HarnessId | null>(null);
  const [logins, setLogins] = useState<ModelLoginView[] | null>(null);
  const [computers, setComputers] = useState<Computers>({ kind: "loading" });
  const [computer, setComputer] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let live = true;
    machineOptions()
      .then((options) => {
        if (!live) return;
        setComputers({ kind: "known", options });
        setComputer((options.find((o) => o.available) ?? options[0])?.provider ?? null);
      })
      .catch(() => live && setComputers({ kind: "unknown" }));
    modelSettings()
      .then((settings) => {
        if (!live) return;
        setLogins(settings.logins);
        setHarness((picked) => picked ?? HARNESSES.find((h) => connectionOf(settings.logins, h) === "connected") ?? "claude");
      })
      .catch(() => live && setHarness((picked) => picked ?? "claude"));
    return () => {
      live = false;
    };
  }, [open]);

  const soldOut = computers.kind === "known" && !computers.options.some((o) => o.available);
  const unconnected = logins !== null && harness !== null && connectionOf(logins, harness) !== "connected";
  const blocked = computers.kind === "loading" || soldOut || harness === null || unconnected;
  const chosen = computers.kind === "known" ? computers.options.find((o) => o.provider === computer) : undefined;

  async function create() {
    if (!name.trim() || busy || blocked) return;
    setBusy(true);
    setError(null);
    const refused = await onMake({ name: name.trim(), job: job.trim(), provider: computer, harness: harness ?? "claude", avatar });
    if (refused) {
      setError(refused);
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => !next && onClose()}
      width={500}
      title="New bot"
      description="Each bot gets a computer of its own."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" form={`${id}-form`} loading={busy} disabled={!name.trim() || offline || blocked}>
            {offline ? "Offline" : soldOut ? "Out of stock" : "Create bot"}
          </Button>
        </>
      }
    >
      <form
        id={`${id}-form`}
        className="grid gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          void create();
        }}
      >
        <div className="flex items-end gap-3.5">
          <AvatarPicker name={name} image={avatar} disabled={busy} onChange={setAvatar} onProblem={setError} />
          <Field label="Name" required htmlFor={`${id}-name`} className="flex-1 gap-1!">
            <Input id={`${id}-name`} required value={name} maxLength={BOT_NAME_LIMIT} autoFocus placeholder="Inbox assistant" autoComplete="off" onChange={(e) => setName(e.target.value)} />
          </Field>
        </div>
        <Field label="Role" htmlFor={`${id}-job`}>
          <Textarea
            id={`${id}-job`}
            value={job}
            maxLength={BOT_JOB_LIMIT}
            rows={3}
            placeholder="Sorts my inbox each morning, drafts replies to anything urgent, and puts meetings on my calendar. Friendly and brief; asks before sending anything."
            onChange={(e) => setJob(e.target.value)}
          />
        </Field>
        <Field label="Default AI agent" required htmlFor={`${id}-harness`}>
          <Select
            id={`${id}-harness`}
            label="Default AI agent"
            value={harness}
            placeholder="Checking your connections…"
            onChange={setHarness}
            options={HARNESSES.map((h) => ({
              value: h,
              label: HARNESS_NAMES[h],
              mark: (
                <span className="flex text-ink">
                  <HarnessLogo harness={h} size={16} />
                </span>
              ),
              hint: logins && connectionOf(logins, h) !== "connected" ? (connectionOf(logins, h) === "expired" ? "Expired" : "Not connected") : undefined,
              disabled: logins !== null && connectionOf(logins, h) !== "connected",
            }))}
          />
        </Field>
        <Field
          label="Computer"
          required
          htmlFor={`${id}-computer`}
          hint={
            computers.kind === "unknown"
              ? "Could not check which computers have room. Create tries the default one."
              : soldOut
                ? "No computer has room for a new bot right now. Try again later."
                : chosen
                  ? `${chosen.perAccount === 1 ? "One of your bots here runs at a time." : `Up to ${chosen.perAccount} of your bots here run at once.`} Any more wait their turn.`
                  : "\u00a0" // Holds the hint's line while the computers load, so the dialog does not grow when it comes.
          }
        >
          <Select
            id={`${id}-computer`}
            label="Computer"
            value={computer}
            disabled={computers.kind !== "known"}
            placeholder={computers.kind === "loading" ? "Checking which computers have room…" : computers.kind === "unknown" ? "The default computer" : "Pick a computer"}
            onChange={setComputer}
            options={
              computers.kind === "known"
                ? computers.options.map((o) => ({
                    value: o.provider,
                    label: o.name,
                    mark: o.provider === SPRITES ? <FlyLogo size={16} /> : <Icon icon={ComputerIcon} size={16} className="text-ink-2" />,
                    hint: o.available ? "In stock" : "Out of stock",
                    disabled: !o.available,
                  }))
                : []
            }
          />
        </Field>
        {error && (
          <p role="alert" className="m-0 text-13 text-bad">
            {error}
          </p>
        )}
      </form>
    </Dialog>
  );
}
