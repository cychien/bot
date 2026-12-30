import { Camera01Icon, FileUploadIcon, Location01Icon } from "@hugeicons/core-free-icons";
import { createContext, type RefObject, useContext, useState } from "react";
import type { ShareKind } from "../../src/wire";
import type { LocationResult, PositionShare } from "../../src/position";
import { locate, skipLocation } from "./location";
import { Button } from "./ui/button";

type Devices = { picker: RefObject<HTMLInputElement | null>; send: (position: PositionShare) => void };
export const Sharing = createContext<Devices | null>(null);

export function chooseAttachment(input: HTMLInputElement | null, photo = false) {
  if (!input) return;
  input.accept = photo ? "image/*" : "";
  input.click();
}

type Reply = (answer: string[]) => void;

export function ShareRequest({ kind, card, onAnswer }: { kind: ShareKind; card: string; onAnswer: Reply }) {
  const sharing = useContext(Sharing);
  if (!sharing) return null;
  if (kind === "location") return <LocationRequest card={card} send={sharing.send} onAnswer={onAnswer} />;
  const photo = kind === "photo";
  return (
    <>
      <p className="m-0 text-13 text-ink-2">Selected files upload to your draft. Review them before sending.</p>
      <div className="flex flex-wrap gap-2">
        <Button variant="primary" icon={photo ? Camera01Icon : FileUploadIcon} onClick={() => chooseAttachment(sharing.picker.current, photo)}>
          {photo ? "Choose photo" : "Choose files"}
        </Button>
        <Button variant="ghost" onClick={() => onAnswer(["Continue without the requested " + kind + "."])}>Skip</Button>
      </div>
    </>
  );
}

function LocationRequest({ card, send, onAnswer }: { card: string; send: Devices["send"]; onAnswer: Reply }) {
  const [result, setResult] = useState<LocationResult | null>(null);
  const [busy, setBusy] = useState(false);
  const device = window.isSecureContext && navigator.geolocation;
  const preview = result && "message" in result ? result.message : null;

  async function find() {
    if (!device || busy) return;
    setBusy(true);
    setResult(null);
    setResult(await locate(device));
    setBusy(false);
  }

  return (
    <>
      <p className="m-0 text-13 text-ink-2" role="status">
        {!device ? "Location is unavailable here. Enter a neighborhood or landmark instead."
          : result && "error" in result ? result.error
          : preview ?? "Preview an approximate location before sharing."}
      </p>
      {device && <p className="m-0 text-13 text-ink-2">Your bot and its model receive this location for this request. The chat shows a receipt without coordinates.</p>}
      <div className="flex flex-wrap gap-2">
        {device && <Button variant="primary" icon={Location01Icon} loading={busy}
          onClick={() => result && "point" in result ? send({ ...result.point, card }) : void find()}>
          {busy ? "Locating…" : preview ? "Share once" : result ? "Try again" : "Get location"}
        </Button>}
        <Button variant="ghost" onClick={() => onAnswer([skipLocation])}>Skip</Button>
      </div>
    </>
  );
}
