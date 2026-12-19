import { Plug01Icon } from "@hugeicons/core-free-icons";
import { type ReactNode, useId, useState } from "react";
import { API_PROVIDERS } from "../../../gateway/src/connectors/recipes";
import type { ConnectionInfo, Settings } from "../../src/config";
import { editConnector, explain } from "./api";
import { Button } from "./ui/button";
import { Dialog } from "./ui/dialog";
import { Field, Input } from "./ui/field";
import { Group, Hint, List, Problem, Row, RowIcon, Toggle } from "./ui/panel";

export type ConnectionProps = { info: Settings; offline: boolean; onInfo: (next: Settings) => void };
export type AppProps = ConnectionProps & { bot: string; connection?: ConnectionInfo };

export function ConnectForm({ onSubmit, label, busy, loading, disabled, problem, children }: {
  onSubmit: () => void;
  label: string;
  busy: boolean;
  loading: boolean;
  disabled: boolean;
  problem: string | null;
  children: ReactNode;
}) {
  const blocked = loading || busy || disabled;
  return (
    <form className="grid min-w-0 gap-4 [overflow-wrap:anywhere]" onSubmit={(e) => {
      e.preventDefault();
      if (!blocked) onSubmit();
    }}>
      {loading ? !problem && <p role="status" className="m-0 text-13 text-ink-3">Loading…</p> : children}
      {problem && <Problem>{problem}</Problem>}
      <Button className="justify-self-end" variant="primary" type="submit" loading={busy} disabled={blocked}>{label}</Button>
    </form>
  );
}

export function ConnectorToggle({ info, id, offline, onInfo }: ConnectionProps & { id: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const c = info.connections?.find((c) => c.id === id);
  if (!c || c.pending) return null;
  return (
    <>
      {error && <span role="alert" className="text-12 text-bad">{error}</span>}
      <Toggle on={c.enabled !== false} label={`Use ${id}`} disabled={offline || busy} onChange={async (enabled) => {
        setBusy(true);
        setError("");
        try {
          onInfo(await editConnector(info.scope, id, { op: "toggle", enabled }));
        } catch (e) {
          setError(explain(e));
        } finally {
          setBusy(false);
        }
      }} />
    </>
  );
}

export function ApiConnections(props: ConnectionProps) {
  const connections = props.info.connections?.filter((c) => c.proposal);
  if (!connections?.length) return null;
  return (
    <Group title="API connections">
      <List>
        {connections.map((c) => <Access key={c.id} {...props} connection={c} />)}
      </List>
      <Hint>Only this bot can use these connections. Pausing keeps your credentials in the Gateway.</Hint>
    </Group>
  );
}

function Access({ connection: c, ...props }: ConnectionProps & { connection: ConnectionInfo }) {
  const [dialog, setDialog] = useState<"edit" | "remove" | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const field = useId();
  const { provider, operations, reason } = c.proposal!;
  const api = API_PROVIDERS[provider];
  const descriptions: Record<string, string> = api.operations;
  const title = api.name + " · " + c.id;

  async function save(secret?: string) {
    setBusy(true);
    setError("");
    try {
      const next = await editConnector(props.info.scope, c.id, secret === undefined ? { op: "remove" } : { op: "connect", provider, operations, secret });
      setDialog(null);
      props.onInfo(next);
    } catch (e) {
      setError(explain(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex items-center pr-3.5">
      <div className="min-w-0 flex-1">
        <Row lead={<RowIcon icon={Plug01Icon} />} title={title} detail={c.pending ? "Needs your permission" : c.enabled === false ? "Paused" : "Read only"}
          disabled={props.offline} onClick={() => { setError(""); setDialog("edit"); }} trail={c.pending ? <span className="text-13 font-medium text-ink">Review</span> : <span />} />
      </div>
      <ConnectorToggle {...props} id={c.id} />
      <Dialog open={dialog !== null} onOpenChange={(open) => { if (!open && !busy) setDialog(null); }}
        title={dialog === "remove" ? "Remove " + title + "?" : title}
        footer={
          <>
            {dialog === "edit" && <Button className="mr-auto" variant="danger-ghost" disabled={busy} onClick={() => setDialog("remove")}>{c.pending ? "Decline" : "Remove"}</Button>}
            <Button variant="ghost" disabled={busy} onClick={() => setDialog(null)}>Cancel</Button>
            {dialog === "remove" ? <Button variant="primary" className="enabled:hover:bg-bad-hover" loading={busy} onClick={() => void save()}>Remove</Button> :
              <Button form={field + "-form"} type="submit" loading={busy} disabled={props.offline} variant="primary">{c.pending ? "Connect" : "Replace key"}</Button>}
          </>
        }>
        {error && <Problem>{error}</Problem>}
        {dialog === "remove" ? <Hint>This deletes the connection and any saved credential for this bot.</Hint> : dialog === "edit" && (
          <form className="grid gap-4" id={field + "-form"} onSubmit={(e) => {
            e.preventDefault();
            const form = e.currentTarget;
            const value = String(new FormData(form).get("secret") ?? "").trim();
            form.reset();
            void save(value);
          }}>
            <div className="grid gap-1 text-14 leading-relaxed text-ink">
              <span className="text-12 text-ink-3">Why the bot asked</span>
              <p className="m-0 [overflow-wrap:anywhere]">{reason}</p>
            </div>
            <div className="rounded-field bg-subtle p-3 text-13 leading-relaxed">
              <b className="font-medium">Read only · {api.host}</b>
              <ul className="mb-0 mt-1 pl-4 text-ink-2">{operations.map((op) => <li key={op}>{descriptions[op]}</li>)}</ul>
            </div>
            <input type="text" hidden readOnly name="username" autoComplete="username" value={props.info.scope + "/" + c.id} />
            <Field htmlFor={field} label={api.credential} hint="The Gateway stores the credential. The bot receives only the results." required>
              <Input id={field} name="secret" type="password" minLength={8} maxLength={4096} autoComplete="new-password" required />
            </Field>
          </form>
        )}
      </Dialog>
    </div>
  );
}
