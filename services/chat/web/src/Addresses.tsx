import { Link01Icon, Mail01Icon } from "@hugeicons/core-free-icons";
import { useId, useState } from "react";
import type { ConnectionInfo, Settings } from "../../src/config";
import { ago } from "./ago";
import { type ConnectorChange, editConnector, explain } from "./api";
import { type ConnectionProps, ConnectorToggle } from "./ConnectorAccess";
import RichText from "./RichText";
import { Button } from "./ui/button";
import { CopyButton } from "./ui/copy";
import { Dialog } from "./ui/dialog";
import { Field, Input } from "./ui/field";
import { Problem, Row, RowIcon } from "./ui/panel";

export const addressIcon = (kind: string) => (kind === "mail" ? Mail01Icon : Link01Icon);

/** One of the bot's own addresses, for the owner to enter at a service. */
function AddressField({ connection }: { connection: ConnectionInfo }) {
  const id = useId();
  return (
    <Field label={`Address for ${connection.label}`} htmlFor={id}>
      <Input id={id} readOnly value={connection.address} className="pr-1 pointer-coarse:pr-1.5" controlClassName="text-ellipsis" onFocus={(e) => e.currentTarget.select()} trail={<CopyButton value={connection.address!} label="Copy address" />} />
    </Field>
  );
}

function useEdit(bot: string, id: string, onInfo: (next: Settings) => void) {
  const [busy, setBusy] = useState<ConnectorChange["op"] | null>(null);
  const [problem, setProblem] = useState("");
  async function edit(change: ConnectorChange) {
    setBusy(change.op);
    setProblem("");
    try {
      onInfo(await editConnector(bot, id, change));
    } catch (error) {
      setProblem(explain(error));
    } finally {
      setBusy(null);
    }
  }
  return { busy, problem, edit };
}

/** In the bot's request: what the owner does at the service. The card closes by itself once something comes from there. */
export function AddressSetup({ bot, connection, offline, onInfo, onDismiss }: { bot: string; connection: ConnectionInfo; offline: boolean; onInfo: (next: Settings) => void; onDismiss: () => void }) {
  const { busy, problem, edit } = useEdit(bot, connection.id, onInfo);
  return (
    <div className="grid min-w-0 gap-3">
      {connection.steps && <Steps>{connection.steps}</Steps>}
      <AddressField connection={connection} />
      {problem && <p role="alert" className="card-problem">{problem}</p>}
      <div className="flex gap-2">
        <Button size="sm" variant="primary" loading={busy === "connect"} disabled={offline || !!busy} onClick={() => void edit({ op: "connect" })}>I added it</Button>
        <Button size="sm" loading={busy === "remove"} disabled={offline || !!busy} onClick={() => (connection.heardAt ? onDismiss() : void edit({ op: "remove" }))}>Not now</Button>
      </div>
      <p className="m-0 text-12 leading-[1.5] text-ink-3">This also connects by itself when {connection.label} first sends something. Give the address to nobody else, as anyone who has it can send to your bot.</p>
    </div>
  );
}

const Steps = ({ children }: { children: string }) => <div className="card-detail jr-markdown"><RichText card>{children}</RichText></div>;

/** In Bot info: the bot's own addresses, each named after the service that sends there. */
export function Addresses({ review, ...props }: ConnectionProps & { review: string | null }) {
  return props.info.connections?.filter((c) => c.address).map((c) => <Address key={c.id} {...props} connection={c} review={review === c.id} />);
}

function Address({ connection: c, review, ...props }: ConnectionProps & { connection: ConnectionInfo; review: boolean }) {
  const [open, setOpen] = useState(review);
  const [removing, setRemoving] = useState(false);
  const { busy, problem, edit } = useEdit(props.info.scope, c.id, props.onInfo);
  const past = c.heardAt === undefined ? null : ago(c.heardAt, Date.now());
  const what = c.provider === "mail" ? "mail" : "notification";
  const heard = past === null ? `No ${what} yet` : `Last ${what} ${past === "now" ? "just now" : `${past} ago`}`;
  return (
    <div>
      <Row
        lead={<RowIcon icon={addressIcon(c.provider)} />}
        title={c.label}
        detail={c.enabled === false ? "Paused" : c.waiting ? "Needs its address" : heard}
        disabled={props.offline}
        onClick={() => {
          setRemoving(false);
          setOpen(true);
        }}
        trail={c.waiting && <span className="text-13 font-medium text-ink">Set up</span>}
        actions={!c.waiting && <ConnectorToggle {...props} id={c.id} />}
      />
      <Dialog
        open={open}
        onOpenChange={setOpen}
        title={removing ? `Remove ${c.label}?` : c.label}
        description={removing ? "Its address stops working, and what waits for it hears nothing more." : c.reason}
        footer={removing ? (
          <>
            <Button variant="ghost" disabled={!!busy} onClick={() => setRemoving(false)}>Cancel</Button>
            <Button variant="danger" loading={busy === "remove"} disabled={props.offline} onClick={() => void edit({ op: "remove" })}>Remove</Button>
          </>
        ) : (
          <>
            <Button variant="danger-ghost" className="mr-auto" disabled={props.offline || !!busy} onClick={() => setRemoving(true)}>Remove</Button>
            {c.waiting && <Button variant="primary" loading={busy === "connect"} disabled={props.offline} onClick={() => void edit({ op: "connect" })}>I added it</Button>}
            {!c.waiting && <Button onClick={() => setOpen(false)}>Close</Button>}
          </>
        )}
      >
        {problem && <Problem>{problem}</Problem>}
        {!removing && (
          <>
            {c.steps && <Steps>{c.steps}</Steps>}
            <AddressField connection={c} />
            <p className="m-0 text-12 leading-[1.5] text-ink-3">{heard}. Anyone who has this address can send to your bot, so give it only to {c.label}.</p>
          </>
        )}
      </Dialog>
    </div>
  );
}
