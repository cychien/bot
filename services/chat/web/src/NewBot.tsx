import { CursorInWindowIcon } from "@hugeicons/core-free-icons";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { type MachineOption, SPRITES, noMoreBots } from "../../../gateway/src/machine";
import { BOT_NAME_LIMIT } from "../../src/clientwire";
import type { HarnessId } from "../../src/wire";
import { machineOptions } from "./api";
import { drawSeed } from "./botLook";
import { DefaultAgentField, useDefaultAgent } from "./DefaultAgentField";
import { RoleField, SpecialtyField } from "./RoleField";
import { NEW_FACE } from "./newBotFlight";
import { NewBotStone } from "./newBotStone";
import { FlyLogo } from "./ui/logos";
import { AvatarPicker } from "./ui/avatar";
import { Button } from "./ui/button";
import { Dialog } from "./ui/dialog";
import { Field, Input } from "./ui/field";
import { Icon } from "./ui/icon";
import { Select } from "./ui/select";

export type Make = (bot: { clientId: string; name: string; job: string; specialty?: string; provider: string | null; harness: HarnessId; avatar: string | null }) => Promise<string | null>;

interface Props {
  open: boolean;
  offline: boolean;
  avatarSeeds: readonly string[];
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

const flyMark = <FlyLogo size={16} />;

function NewBotForm({ open, offline, avatarSeeds, onClose, onMake }: Props) {
  const id = useId();
  const [clientId, setClientId] = useState(() => drawSeed(avatarSeeds));
  const [name, setName] = useState("");
  const [role, setRole] = useState("");
  const [specialty, setSpecialty] = useState("");
  const [avatar, setAvatar] = useState<string | null>(null);
  const agent = useDefaultAgent(open);
  const [computers, setComputers] = useState<Computers>({ kind: "loading" });
  const [computer, setComputer] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const stone = useRef<NewBotStone>(null);
  const setFace = useCallback((face: HTMLDivElement) => {
    const actor = new NewBotStone(face);
    stone.current = actor;
    return () => {
      actor.stop();
      stone.current = null;
    };
  }, []);
  useEffect(() => stone.current?.wait(busy), [busy]);
  useEffect(() => stone.current?.trouble(error !== null), [error]);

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
    return () => {
      live = false;
    };
  }, [open]);

  const soldOut = computers.kind === "known" && !computers.options.some((o) => o.available);
  const botLimit = computers.kind === "known" ? computers.options.find((o) => o.botLimit)?.botLimit : undefined;
  const blocked = computers.kind === "loading" || soldOut || agent.blocked;
  const chosen = computers.kind === "known" ? computers.options.find((o) => o.provider === computer) : undefined;

  function draw() {
    flushSync(() => setClientId(drawSeed([...avatarSeeds, clientId])));
    stone.current?.drawn();
  }

  async function create() {
    if (!name.trim() || busy || blocked || !agent.value) return;
    setBusy(true);
    setError(null);
    const refused = await onMake({ clientId, name: name.trim(), job: role.trim(), specialty: specialty.trim(), provider: computer, harness: agent.value, avatar });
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
            {offline ? "Offline" : botLimit ? "No room" : soldOut ? "Out of stock" : "Create bot"}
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
        onFocus={(event) => stone.current?.watch(event.target)}
        onSelect={(event) => stone.current?.watch(event.target as Element)}
        onInput={(event) => stone.current?.typed(event.target as Element)}
      >
        <div className="flex items-end gap-3.5">
          <div
            ref={setFace}
            {...{ [NEW_FACE]: "" }}
            onPointerEnter={(event) => event.pointerType === "mouse" && stone.current?.pet(true)}
            onPointerLeave={() => stone.current?.pet(false)}
          >
            <AvatarPicker seed={clientId} image={avatar} disabled={busy} onChange={setAvatar} onProblem={setError} onDraw={draw} />
          </div>
          <Field label="Name" required htmlFor={`${id}-name`} className="flex-1 gap-1!">
            <Input id={`${id}-name`} required value={name} maxLength={BOT_NAME_LIMIT} autoFocus placeholder="Inbox assistant" autoComplete="off" onChange={(e) => setName(e.target.value)} />
          </Field>
        </div>
        <SpecialtyField value={specialty} onChange={setSpecialty} />
        <RoleField value={role} onChange={setRole} />
        <DefaultAgentField agent={agent} disabled={busy || offline} />
        <Field
          label="Computer"
          required
          htmlFor={`${id}-computer`}
          hint={
            computers.kind === "unknown"
              ? "Could not check which computers have room. Create tries the default one."
              : botLimit
                ? noMoreBots(botLimit)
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
            placeholderMark={computers.kind === "loading" ? flyMark : undefined}
            placeholder={computers.kind === "loading" ? "Checking which computers have room…" : computers.kind === "unknown" ? "The default computer" : "Pick a computer"}
            onChange={setComputer}
            options={
              computers.kind === "known"
                ? computers.options.map((o) => ({
                    value: o.provider,
                    label: o.name,
                    mark: o.provider === SPRITES ? flyMark : <Icon icon={CursorInWindowIcon} size={16} className="text-ink-2" />,
                    hint: o.available ? "In stock" : o.botLimit ? "No room" : "Out of stock",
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
