import { LaptopIcon } from "@hugeicons/core-free-icons";
import type { ComputerView } from "../../src/computerwire";
import type { MacApp, MacState } from "../../src/macapp";
import type { Lent } from "../../src/wire";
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
            {others.map(({ id, name, lends, here, seenAt }) => (
              <Row
                key={id}
                lead={<RowIcon icon={LaptopIcon} />}
                title={name}
                detail={`Lends ${named(lends.map((what) => LENDS[what]))} · ${here ? "On now" : `Last seen ${since(seenAt)}`}`}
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

const LENDS: Record<Lent, string> = { network: "its internet connection", chrome: "Chrome" };
const RESTING = { offline: "Waiting for this Mac to be online", metered: "Paused on a phone hotspot or a low data connection" };

function ThisMac({ app, mac }: { app: MacApp; mac: MacState }) {
  const lending = mac.lends.includes("network");
  return (
    <Group title="This Mac">
      <List>
        <Row
          title="Internet connection"
          detail={connection(mac)}
          trail={<Toggle on={lending} label="Let bots use this Mac’s internet connection" onChange={(on) => void app.lend("network", on)} />}
        />
        {mac.chrome && (
          <Row
            title="Google Chrome"
            detail={chrome(mac, mac.chrome)}
            trail={<Toggle on={mac.lends.includes("chrome")} disabled={!mac.chrome.installed} label="Let bots use Google Chrome on this Mac" onChange={(on) => void app.lend("chrome", on)} />}
          />
        )}
        <Row
          title="Open at login"
          detail={mac.opensAtLogin ? "Bucky starts with this Mac" : "Your bots can use this Mac only while Bucky is open"}
          trail={<Toggle on={mac.opensAtLogin} label="Open Bucky at login" onChange={(on) => void app.openAtLogin(on)} />}
        />
      </List>
      <Hint>Used only for websites that turn your bots’ computers away. Your bots can’t reach your files, your own browser or anything else on your network.</Hint>
    </Group>
  );
}

function connection({ lends, resting, today: { bytes, sites } }: MacState): string {
  if (!lends.includes("network")) return lends.includes("chrome") ? "Only in Chrome on this Mac" : "Your bots can’t use it";
  if (resting) return RESTING[resting];
  if (bytes === 0) return "On · Not used today";
  const named = sites.slice(0, 3).map(({ site }) => site);
  const more = sites.length - named.length;
  return `${size(bytes)} used today · ${named.join(", ")}${more ? ` and ${more} more` : ""}`;
}

function chrome({ lends, resting }: MacState, { installed, bots }: NonNullable<MacState["chrome"]>): string {
  if (!installed) return "Not installed on this Mac";
  if (!lends.includes("chrome")) return "Your bots can’t use it";
  if (resting) return RESTING[resting];
  const open = bots.filter(({ open }) => open).map(({ name }) => name);
  return open.length > 0 ? `Open now for ${named(open)}` : "In separate windows, without your sign-ins";
}

const named = (all: string[]) => new Intl.ListFormat("en").format(all);

function size(bytes: number): string {
  const mb = bytes / 1e6;
  return mb < 1 ? "Under 1 MB" : mb < 1000 ? `${Math.round(mb)} MB` : `${(mb / 1000).toFixed(1)} GB`;
}

function since(at: number): string {
  const past = ago(at, Date.now());
  return past === "now" ? "just now" : `${past} ago`;
}
