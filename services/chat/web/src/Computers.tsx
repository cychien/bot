import { LaptopIcon } from "@hugeicons/core-free-icons";
import type { ComputerView } from "../../src/computerwire";
import type { MacApp, MacState } from "../../src/macapp";
import { ago } from "./ago";
import { macApp, useMacState } from "./macApp";
import { Group, Hint, List, Row, RowButton, RowIcon, Toggle } from "./ui/panel";

interface Props {
  computers: ComputerView[];
  offline: boolean;
  onForget: (id: string) => void;
}

/** What the owner lends their bots from their own computers. */
export function Computers({ computers, offline, onForget }: Props) {
  const mac = useMacState();
  const others = computers.filter(({ id }) => id !== mac?.id);
  return (
    <>
      {macApp && mac && <ThisMac app={macApp} mac={mac} />}
      {others.length > 0 && (
        <Group title={mac ? "Other computers" : "Your computers"}>
          <List>
            {others.map(({ id, name, here, seenAt }) => (
              <Row
                key={id}
                lead={<RowIcon icon={LaptopIcon} />}
                title={name}
                detail={`Lends its internet connection · ${here ? "On now" : `Last seen ${since(seenAt)}`}`}
                trail={<RowButton disabled={offline} onClick={() => onForget(id)}>Forget</RowButton>}
              />
            ))}
          </List>
          <Hint>Your bots open websites that turn their own computers away through these, while the Bucky app runs there.</Hint>
        </Group>
      )}
    </>
  );
}

function ThisMac({ app, mac }: { app: MacApp; mac: MacState }) {
  const lending = mac.lends.includes("network");
  return (
    <Group title="This Mac">
      <List>
        <Row
          title="Internet connection"
          detail={lending ? using(mac) : "Your bots can’t use it"}
          trail={<Toggle on={lending} label="Let bots use this Mac’s internet connection" onChange={(on) => void app.lend("network", on)} />}
        />
        <Row
          title="Open at login"
          detail={mac.opensAtLogin ? "Bucky starts with this Mac" : "Your bots can use this Mac only while Bucky is open"}
          trail={<Toggle on={mac.opensAtLogin} label="Open Bucky at login" onChange={(on) => void app.openAtLogin(on)} />}
        />
      </List>
      <Hint>Used only for websites that turn your bots’ computers away. Your bots can’t reach this Mac or anything else on your network.</Hint>
    </Group>
  );
}

function using({ resting, today: { bytes, sites } }: MacState): string {
  if (resting === "offline") return "Waiting for this Mac to be online";
  if (resting === "metered") return "Paused on a phone hotspot or a low data connection";
  if (bytes === 0) return "On · Not used today";
  const named = sites.slice(0, 3).map(({ site }) => site);
  const more = sites.length - named.length;
  return `${size(bytes)} used today · ${named.join(", ")}${more ? ` and ${more} more` : ""}`;
}

function size(bytes: number): string {
  const mb = bytes / 1e6;
  return mb < 1 ? "Under 1 MB" : mb < 1000 ? `${Math.round(mb)} MB` : `${(mb / 1000).toFixed(1)} GB`;
}

function since(at: number): string {
  const past = ago(at, Date.now());
  return past === "now" ? "just now" : `${past} ago`;
}
